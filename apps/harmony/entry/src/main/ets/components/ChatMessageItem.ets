import { externalDestination, isContactLink } from '../utils/ExternalLink';
import { common, Want } from '@kit.AbilityKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { promptAction } from '@kit.ArkUI';
import {
  ChatMessage,
  InlineSpan,
  isCallbackRow,
  isCompactInProgressCode,
  isServiceRestartCode,
  MarkdownBlock,
  MediaAttachment,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  ToolItem
} from '../model/Models';
import {
  clearInlineSpanCache,
  CODE_COLLAPSED_PREVIEW_LINES,
  getCollapsedCodePreview,
  parseAssistantMarkdown,
  ParsedAssistant,
  parseInlineSpans,
  shouldCollapseCodeBlock
} from '../model/MarkdownParser';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { ThemeColors } from '../theme/ThemePalette';
import {
  humanizeError,
  humanizePermissionSummary,
  humanizeToolActionLabel,
  humanizeToolName,
  humanizeToolStatus,
  humanizeToolStepDetail
} from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';
import {
  formatApprovalRiskLabel,
  formatApprovalStatusLabel,
  formatDurationClock,
  formatFileSize,
  getFileTypeBadge,
  isApprovalHighRiskLevel,
  isApprovalStatusApproved,
  isApprovalStatusSettled,
  isSystemActionUiCardType,
  isAudioAttachment,
  isAudioPathOrExt,
  isImageAttachment,
  isImagePathOrExt,
  isShellLanguage,
  isVideoAttachment,
  isVideoPathOrExt,
  ParsedUiCard,
  parseUiCardBlock,
  UiKvItem,
  UiStatItem,
  UiStatPair,
  UiStepItem,
  UiSubCardItem
} from './ChatUiCardParser';

function blockIdxOrZero(idx: number): number {
  return idx >= 0 ? idx : 0;
}

const MAX_PARSE_CACHE_SIZE: number = 200;


class ParsedCacheEntry {
  revision: number = -1;
  text: string = '';
  streaming: boolean = false;
  parsed: ParsedAssistant = new ParsedAssistant();
}

const assistantParseCache: Map<string, ParsedCacheEntry> = new Map<string, ParsedCacheEntry>();
const assistantParseCacheOrder: string[] = [];

export function clearAssistantParseCache(): void {
  assistantParseCache.clear();
  assistantParseCacheOrder.length = 0;
  clearInlineSpanCache();
}

export function getCachedParsedAssistant(msg: ChatMessage): ParsedAssistant {
  // Fast path 1: reuse pre-parsed result attached by ChatStreamController / ClarvyApiClient (zero double parse)
  if (
    msg.parsedCache !== null &&
    msg.parsedCacheText === msg.text &&
    msg.parsedCacheStreaming === msg.streaming
  ) {
    return msg.parsedCache;
  }

  // Fast path 2: per-message-id cache slot (in-place overwrite during streaming prevents cache avalanche)
  const cacheKey: string = msg.id.length > 0 ? msg.id : (msg.localKey.length > 0 ? msg.localKey : ('anon_' + msg.ts.toString()));
  const existing: ParsedCacheEntry | undefined = assistantParseCache.get(cacheKey);
  if (existing !== undefined && existing.text === msg.text && existing.streaming === msg.streaming) {
    existing.revision = msg.revision;
    return existing.parsed;
  }

  const parsed: ParsedAssistant = parseAssistantMarkdown(msg.text);
  msg.parsedCache = parsed;
  msg.parsedCacheRev = msg.revision;
  msg.parsedCacheText = msg.text;
  msg.parsedCacheStreaming = msg.streaming;

  if (existing !== undefined) {
    existing.revision = msg.revision;
    existing.text = msg.text;
    existing.streaming = msg.streaming;
    existing.parsed = parsed;
    return parsed;
  }

  const entry: ParsedCacheEntry = new ParsedCacheEntry();
  entry.revision = msg.revision;
  entry.text = msg.text;
  entry.streaming = msg.streaming;
  entry.parsed = parsed;
  assistantParseCacheOrder.push(cacheKey);
  assistantParseCache.set(cacheKey, entry);
  while (assistantParseCacheOrder.length > MAX_PARSE_CACHE_SIZE) {
    const oldestKey: string | undefined = assistantParseCacheOrder.shift();
    if (oldestKey !== undefined) {
      assistantParseCache.delete(oldestKey);
    }
  }
  return parsed;
}

@Component
export struct ChatMessageItem {
  api: ClarvyApiClient = getSharedApiClient();
  msgKey: string = '';
  initialMsg: ChatMessage = new ChatMessage();
  getMessageByKey: (key: string) => ChatMessage | null = () => null;
  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenExploreRoute: (path: string, title: string) => void = () => {};
  onPreviewImage: (signedUrl: string, title: string) => void = () => {};
  onOpenVideoPlayer: (signedUrl: string, title: string) => void = () => {};
  onToggleAudioPlay: (signedUrl: string, title: string) => void = () => {};
  onOpenMessageMenu: (msg: ChatMessage, cleanText: string) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Consume('clarvy_chat_colors') colors: ThemeColors;
  @Consume('clarvy_msg_signal') @Watch('onMsgSignal') msgSignal: string;
  @Consume('clarvy_last_assistant_key') lastAssistantKey: string;
  @Consume('clarvy_chat_streaming') chatStreaming: boolean;
  @Consume('clarvy_active_session_id') activeSessionId: string;
  @Consume('clarvy_audio_url') playingAudioUrl: string;
  @Consume('clarvy_audio_paused') playingAudioPaused: boolean;
  @Consume('clarvy_audio_cur_sec') playingAudioCurSec: number;
  @Consume('clarvy_audio_dur_sec') playingAudioDurSec: number;

  @State itemMsg: ChatMessage = new ChatMessage();
  @State parsed: ParsedAssistant = new ParsedAssistant();
  @State effectiveOptionGroups: OptionGroup[] = [];
  @State signedMediaTick: number = 0;
  @State openingMediaUrl: string = '';

  @State thinkingToggled: boolean = false;
  @State toolsExpanded: boolean = false;
  @State copiedBlockKey: string = '';
  @State codeWrapEnabled: boolean = false;
  @State expandedCodeKeys: string[] = [];
  @State handoffContinuedKeys: string[] = [];
  @State approvalDecisionEntries: string[] = [];
  @State selectedOptionKeys: string[] = [];
  @State submittedOptionGroupKeys: string[] = [];
  @State permAnswerKeys: string[] = [];
  @State permOtherOpenKeys: string[] = [];
  @State permCustomTick: number = 0;

  private copyResetTimer: number = -1;
  private lastRevision: number = -1;
  private lastRefId: string = '';
  private parsedUiCards: Map<number, ParsedUiCard> = new Map<number, ParsedUiCard>();
  private signedUrlMap: Map<string, string> = new Map<string, string>();
  private signingInFlight: Map<string, boolean> = new Map<string, boolean>();
  private imageErrorRetried: Map<string, boolean> = new Map<string, boolean>();
  private permCustomInputs: Map<string, string> = new Map<string, string>();
  private isDisposed: boolean = false;

  aboutToAppear(): void {
    this.isDisposed = false;
    const latest: ChatMessage | null = this.getMessageByKey(this.msgKey);
    this.applyMessage(latest !== null ? latest : this.initialMsg);
  }

  aboutToDisappear(): void {
    this.isDisposed = true;
    if (this.copyResetTimer !== -1) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = -1;
    }
  }

  onMsgSignal(): void {
    const sep: number = this.msgSignal.indexOf('|');
    const targetKey: string = sep >= 0 ? this.msgSignal.substring(0, sep) : '';
    if (targetKey !== '*' && targetKey !== this.msgKey && targetKey !== this.itemMsg.id) {
      return;
    }
    const fresh: ChatMessage | null = this.getMessageByKey(this.msgKey);
    if (fresh === null) {
      return;
    }
    if (
      fresh.revision === this.lastRevision &&
      fresh.id === this.lastRefId &&
      fresh.text === this.itemMsg.text &&
      fresh.status === this.itemMsg.status &&
      fresh.streaming === this.itemMsg.streaming
    ) {
      return;
    }
    this.applyMessage(fresh);
  }

  private applyMessage(fresh: ChatMessage): void {
    this.lastRevision = fresh.revision;
    this.lastRefId = fresh.id;

    if (fresh.role !== 'user' && fresh.role !== 'system' && fresh.role !== 'permission') {
      const nextParsed: ParsedAssistant = getCachedParsedAssistant(fresh);
      this.parsed = nextParsed;
      this.parsedUiCards.clear();
      for (let i: number = 0; i < nextParsed.blocks.length; i++) {
        const blk: MarkdownBlock = nextParsed.blocks[i];
        const langLower: string = blk.language.toLowerCase();
        if (
          blk.type === 'ui_card' ||
          blk.type === 'openui' ||
          (blk.type === 'code' && (langLower === 'ui' || langLower === 'openui'))
        ) {
          this.parsedUiCards.set(i, parseUiCardBlock(blk));
        } else if (blk.type === 'image' && blk.mediaUrl.length > 0) {
          this.ensureUrlSigned(blk.mediaUrl);
        }
      }
      this.effectiveOptionGroups = fresh.optionGroups.length > 0 ? fresh.optionGroups : nextParsed.optionGroups;
    } else {
      this.parsedUiCards.clear();
      this.effectiveOptionGroups = [];
    }

    if (fresh === this.itemMsg) {
      this.itemMsg = fresh.clone();
    } else {
      this.itemMsg = fresh;
    }

    this.ensureMediaSigned(this.itemMsg.media);
  }

  private ensureUrlSigned(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (this.signedUrlMap.has(trimmed) || this.signingInFlight.has(trimmed)) {
      return;
    }
    const fastCached: string = this.api.peekCachedSignedUrl(trimmed);
    if (fastCached.length > 0) {
      this.signedUrlMap.set(trimmed, fastCached);
      return;
    }
    this.signingInFlight.set(trimmed, true);
    this.api.signMediaUrl(trimmed).then((res: ApiResult<string>) => {
      this.signingInFlight.delete(trimmed);
      if (this.isDisposed) {
        return;
      }
      if (res.ok && res.data !== null && res.data.length > 0) {
        this.signedUrlMap.set(trimmed, res.data);
        this.signedMediaTick += 1;
      } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        this.signedUrlMap.set(trimmed, trimmed);
        this.signedMediaTick += 1;
      }
    }).catch(() => {
      this.signingInFlight.delete(trimmed);
      if (this.isDisposed) {
        return;
      }
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        this.signedUrlMap.set(trimmed, trimmed);
        this.signedMediaTick += 1;
      }
    });
  }

  private handleSignedImageLoadError(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0 || this.imageErrorRetried.get(trimmed) === true) {
      return;
    }
    this.imageErrorRetried.set(trimmed, true);
    this.signedUrlMap.delete(trimmed);
    this.api.invalidateSignedUrl(trimmed);
    this.signedMediaTick += 1;
    this.ensureUrlSigned(trimmed);
  }

  private ensureMediaSigned(media: MediaAttachment[]): void {
    for (let i: number = 0; i < media.length; i++) {
      const att: MediaAttachment = media[i];
      if (!isImageAttachment(att)) {
        continue;
      }
      this.ensureUrlSigned(att.url);
    }
  }

  private openSignedMediaFile(rawUrl: string, filename: string, mediaKind: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      promptAction.showToast({ message: '文件地址为空', duration: 1600 });
      return;
    }
    triggerLightTap();
    const isImage: boolean = mediaKind === 'image' || isImagePathOrExt(trimmed) || isImagePathOrExt(filename);
    const isVideo: boolean = mediaKind === 'video' || isVideoPathOrExt(trimmed) || isVideoPathOrExt(filename);
    const isAudio: boolean = mediaKind === 'audio' || isAudioPathOrExt(trimmed) || isAudioPathOrExt(filename);
    const cachedSigned: string | undefined = this.signedUrlMap.get(trimmed);
    if (cachedSigned !== undefined && cachedSigned.length > 0) {
      if (isImage) {
        this.onPreviewImage(cachedSigned, filename);
      } else if (isVideo) {
        this.onOpenVideoPlayer(cachedSigned, filename);
      } else if (isAudio) {
        this.onToggleAudioPlay(cachedSigned, filename);
      } else {
        this.launchSignedFileUrl(cachedSigned, filename);
      }
      return;
    }
    this.openingMediaUrl = trimmed;
    this.api.signMediaUrl(trimmed).then((res: ApiResult<string>) => {
      if (this.isDisposed) {
        return;
      }
      this.openingMediaUrl = '';
      if (res.ok && res.data !== null && res.data.length > 0) {
        this.signedUrlMap.set(trimmed, res.data);
        this.signedMediaTick += 1;
        if (isImage) {
          this.onPreviewImage(res.data, filename);
        } else if (isVideo) {
          this.onOpenVideoPlayer(res.data, filename);
        } else if (isAudio) {
          this.onToggleAudioPlay(res.data, filename);
        } else {
          this.launchSignedFileUrl(res.data, filename);
        }
      } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        if (isImage) {
          this.onPreviewImage(trimmed, filename);
        } else if (isVideo) {
          this.onOpenVideoPlayer(trimmed, filename);
        } else if (isAudio) {
          this.onToggleAudioPlay(trimmed, filename);
        } else {
          this.launchSignedFileUrl(trimmed, filename);
        }
      } else {
        promptAction.showToast({ message: '暂时无法打开该文件，请稍后重试', duration: 2000 });
      }
    }).catch(() => {
      if (this.isDisposed) {
        return;
      }
      this.openingMediaUrl = '';
      promptAction.showToast({ message: '获取文件预览链接失败，请检查网络', duration: 2000 });
    });
  }

  private launchSignedFileUrl(signedUrl: string, title: string): void {
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: signedUrl
      };
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      ctx.startAbility(want).catch(() => {
        this.onOpenExploreRoute(signedUrl, title.length > 0 ? title : '文件预览');
      });
    } catch (_err) {
      this.onOpenExploreRoute(signedUrl, title.length > 0 ? title : '文件预览');
    }
  }

  private getSignedImageUrl(rawUrl: string): string {
    if (this.signedMediaTick < 0) {
      return '';
    }
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return '';
    }
    const signed: string | undefined = this.signedUrlMap.get(trimmed);
    if (signed !== undefined && signed.length > 0) {
      return signed;
    }
    const fastCached: string = this.api.peekCachedSignedUrl(trimmed);
    if (fastCached.length > 0) {
      this.signedUrlMap.set(trimmed, fastCached);
      return fastCached;
    }
    return '';
  }

  private isLastAssistantMessage(): boolean {
    return this.lastAssistantKey.length > 0 && this.lastAssistantKey === this.msgKey;
  }

  private getInlineSpans(rawText: string): InlineSpan[] {
    return parseInlineSpans(rawText);
  }

  private handleInlineLinkClick(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (trimmed.startsWith('clarvy-media://')) {
      const mediaPath: string = trimmed.substring('clarvy-media://'.length).trim();
      const slashIdx: number = mediaPath.lastIndexOf('/');
      const name: string = slashIdx >= 0 ? mediaPath.substring(slashIdx + 1) : mediaPath;
      this.openSignedMediaFile(mediaPath, name, isImagePathOrExt(mediaPath) ? 'image' : 'file');
      return;
    }
    triggerLightTap();
    if (trimmed.startsWith('/')) {
      this.onOpenExploreRoute(trimmed, '网页详情');
      return;
    }
    const lower: string = trimmed.toLowerCase();
    const destination: string = externalDestination(trimmed);
    if (destination.length === 0) {
      promptAction.showToast({ message: '不支持打开此类型链接', duration: 1600 });
      return;
    }
    const baseUrl: string = this.api.getBaseUrl().trim();
    if (baseUrl.length > 0 && (trimmed === baseUrl || trimmed.startsWith(baseUrl + '/'))) {
      const rel: string = trimmed.substring(baseUrl.length);
      this.onOpenExploreRoute(rel.length > 0 && rel.startsWith('/') ? rel : '/', '网页详情');
      return;
    }
    if (lower.startsWith('https://')) {
      this.openExternalUrl(trimmed);
      return;
    }
    const cancelBtn: promptAction.Button = { text: '取消', color: this.colors.muted };
    const openBtn: promptAction.Button = { text: '继续打开', color: this.colors.accent };
    const opts: promptAction.ShowDialogOptions = {
      title: '即将离开从简',
      message: '即将在系统应用中打开 ' + destination + '，是否继续？',
      buttons: [cancelBtn, openBtn]
    };
    promptAction.showDialog(opts).then((res: promptAction.ShowDialogSuccessResponse) => {
      if (res.index === 1) {
        this.openExternalUrl(trimmed);
      }
    }).catch(() => {});
  }

  private openExternalUrl(url: string): void {
    try {
      const want: Want = {
        action: url.toLowerCase().startsWith('tel:') ? 'ohos.want.action.dial' : 'ohos.want.action.viewData',
        entities: isContactLink(url) ? [] : ['entity.system.browsable'],
        uri: url
      };
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      ctx.startAbility(want).catch(() => {
        promptAction.showToast({ message: '无法打开系统应用', duration: 1600 });
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统应用', duration: 1600 });
      }
    }
  }

  private getInteractiveViewRoute(): string {
    const sid: string = this.activeSessionId.trim();
    if (sid.length > 0) {
      return '/s/' + sid;
    }
    return '/';
  }

  private getBlockListLevel(blockIdx: number, liIdx: number): number {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b !== null && liIdx >= 0 && liIdx < b.itemLevels.length) {
      return b.itemLevels[liIdx];
    }
    return 0;
  }

  private getBlockListMarker(blockIdx: number, liIdx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    const lvl: number = this.getBlockListLevel(blockIdx, liIdx);
    if (lvl >= 1) {
      return '◦';
    }
    if (b !== null && b.ordered) {
      const startNum: number = b.startNumber > 0 ? b.startNumber : 1;
      const topIdx: number = b.itemTopIndexes === null ? liIdx : b.itemTopIndexes[liIdx];
      return (startNum + topIdx).toString() + '.';
    }
    return '•';
  }

  private getBlockCodeLineCount(idx: number): number {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null) {
      return 0;
    }
    if (b.lineCount > 0) {
      return b.lineCount;
    }
    if (b.text.length === 0) {
      return 0;
    }
    let count: number = 1;
    let pos: number = b.text.indexOf('\n');
    while (pos >= 0) {
      count++;
      pos = b.text.indexOf('\n', pos + 1);
    }
    return count;
  }

  private getCodeBlockKey(blockIdx: number): string {
    return this.msgKey + '_code_' + blockIdx.toString();
  }

  private isCodeBlockExpanded(blockIdx: number): boolean {
    const key: string = this.getCodeBlockKey(blockIdx);
    for (let i: number = 0; i < this.expandedCodeKeys.length; i++) {
      if (this.expandedCodeKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private setCodeBlockExpanded(blockIdx: number, expanded: boolean): void {
    triggerLightTap();
    const key: string = this.getCodeBlockKey(blockIdx);
    const next: string[] = [];
    for (let i: number = 0; i < this.expandedCodeKeys.length; i++) {
      if (this.expandedCodeKeys[i] !== key) {
        next.push(this.expandedCodeKeys[i]);
      }
    }
    if (expanded) {
      next.push(key);
    }
    this.expandedCodeKeys = next;
  }

  private isCodeBlockCollapsedNow(blockIdx: number): boolean {
    const lines: number = this.getBlockCodeLineCount(blockIdx);
    return shouldCollapseCodeBlock(lines, this.itemMsg.streaming) && !this.isCodeBlockExpanded(blockIdx);
  }

  private canCollapseCodeBlock(blockIdx: number): boolean {
    return shouldCollapseCodeBlock(this.getBlockCodeLineCount(blockIdx), this.itemMsg.streaming);
  }

  private getDisplayCodeText(blockIdx: number): string {
    const fullText: string = this.getBlockText(blockIdx);
    if (this.isCodeBlockCollapsedNow(blockIdx)) {
      return getCollapsedCodePreview(fullText, CODE_COLLAPSED_PREVIEW_LINES);
    }
    return fullText;
  }

  private isHandoffContinued(blockIdx: number): boolean {
    const key: string = this.msgKey + '_bh_' + blockIdx.toString();
    for (let i: number = 0; i < this.handoffContinuedKeys.length; i++) {
      if (this.handoffContinuedKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private markHandoffContinued(blockIdx: number, continuePrompt: string): void {
    if (this.chatStreaming || this.isHandoffContinued(blockIdx)) {
      return;
    }
    triggerConfirmTap();
    const key: string = this.msgKey + '_bh_' + blockIdx.toString();
    const next: string[] = this.handoffContinuedKeys.slice();
    next.push(key);
    this.handoffContinuedKeys = next;
    const msg: string = continuePrompt.trim().length > 0 ? continuePrompt.trim() : '我已完成浏览器中的操作，请继续任务。';
    this.onSendMessage(msg, []);
  }

  private getApprovalDecision(blockIdx: number): string {
    const prefix: string = this.msgKey + '_ap_' + blockIdx.toString() + '|';
    for (let i: number = 0; i < this.approvalDecisionEntries.length; i++) {
      if (this.approvalDecisionEntries[i].startsWith(prefix)) {
        return this.approvalDecisionEntries[i].substring(prefix.length);
      }
    }
    return '';
  }

  private isApprovalSettled(blockIdx: number): boolean {
    return isApprovalStatusSettled(this.getApprovalDecision(blockIdx), this.getUiCard(blockIdx).approvalStatus);
  }

  private isApprovalApproved(blockIdx: number): boolean {
    return isApprovalStatusApproved(this.getApprovalDecision(blockIdx), this.getUiCard(blockIdx).approvalStatus);
  }

  private isSystemActionCard(blockIdx: number): boolean {
    return isSystemActionUiCardType(this.getUiCard(blockIdx).rawType);
  }

  private getApprovalStatusLabel(blockIdx: number): string {
    const card: ParsedUiCard = this.getUiCard(blockIdx);
    if (isSystemActionUiCardType(card.rawType)) {
      const serverLabel: string = formatApprovalStatusLabel('', card.approvalStatus);
      return serverLabel.length > 0 ? serverLabel : '需网页确认';
    }
    return formatApprovalStatusLabel(this.getApprovalDecision(blockIdx), card.approvalStatus);
  }

  private getApprovalRiskLabel(riskRaw: string): string {
    return formatApprovalRiskLabel(riskRaw);
  }

  private isApprovalHighRisk(riskRaw: string): boolean {
    return isApprovalHighRiskLevel(riskRaw);
  }

  private submitApprovalDecision(blockIdx: number, approved: boolean): void {
    const card: ParsedUiCard = this.getUiCard(blockIdx);
    // System actions require server-verified browser challenge+confirm; never fake local approval or send chat text.
    if (isSystemActionUiCardType(card.rawType)) {
      return;
    }
    if (this.chatStreaming || this.isApprovalSettled(blockIdx)) {
      return;
    }
    triggerConfirmTap();
    const entry: string = this.msgKey + '_ap_' + blockIdx.toString() + '|' + (approved ? 'approved' : 'rejected');
    const next: string[] = this.approvalDecisionEntries.slice();
    next.push(entry);
    this.approvalDecisionEntries = next;
    const suffix: string = card.approvalTicketId.length > 0 ? (' (' + card.approvalTicketId + ')') : '';
    const prefix: string = approved ? '批准执行：' : '拒绝执行：';
    this.onSendMessage(prefix + card.title + suffix, []);
  }

  private isAudioUrlPlaying(rawUrl: string): boolean {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0 || this.playingAudioUrl.length === 0) {
      return false;
    }
    const signed: string = this.getSignedImageUrl(trimmed);
    return (signed.length > 0 && signed === this.playingAudioUrl) || trimmed === this.playingAudioUrl;
  }

  private getAudioProgressPercent(rawUrl: string): number {
    if (!this.isAudioUrlPlaying(rawUrl) || this.playingAudioDurSec <= 0) {
      return 0;
    }
    const pct: number = Math.floor((this.playingAudioCurSec / this.playingAudioDurSec) * 100);
    if (pct < 0) {
      return 0;
    }
    if (pct > 100) {
      return 100;
    }
    return pct;
  }

  private getAudioTimeSubtitle(rawUrl: string, sizeBytes: number): string {
    if (this.isAudioUrlPlaying(rawUrl)) {
      const curStr: string = formatDurationClock(this.playingAudioCurSec);
      const durStr: string = this.playingAudioDurSec > 0 ? formatDurationClock(this.playingAudioDurSec) : '--:--';
      return (this.playingAudioPaused ? '已暂停 · ' : '播放中 · ') + curStr + ' / ' + durStr;
    }
    const sizeText: string = formatFileSize(sizeBytes);
    return sizeText.length > 0 ? (sizeText + ' · 点击播放音频') : '点击内联播放音频';
  }

  private getBlockTableHeaders(blockIdx: number): string[] {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    return b !== null ? b.tableHeaders : [];
  }

  private getBlockTableRows(blockIdx: number): string[][] {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    return b !== null ? b.tableRows : [];
  }

  private getUiCard(blockIdx: number): ParsedUiCard {
    const existing: ParsedUiCard | undefined = this.parsedUiCards.get(blockIdx);
    if (existing !== undefined) {
      return existing;
    }
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b !== null) {
      const parsedCard: ParsedUiCard = parseUiCardBlock(b);
      this.parsedUiCards.set(blockIdx, parsedCard);
      return parsedCard;
    }
    return new ParsedUiCard();
  }

  private isBlockUiCard(blockIdx: number): boolean {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b === null) {
      return false;
    }
    if (b.type === 'ui_card' || b.type === 'openui') {
      return true;
    }
    if (b.type === 'code') {
      const langLower: string = b.language.toLowerCase();
      return langLower === 'ui' || langLower === 'openui';
    }
    return false;
  }

  private getUiCalloutAccent(tone: string): string {
    if (tone === 'success' || tone === 'ok' || tone === 'done') {
      return this.colors.success;
    }
    if (tone === 'warning' || tone === 'warn' || tone === 'caution') {
      return this.colors.warning;
    }
    if (tone === 'danger' || tone === 'error') {
      return this.colors.danger;
    }
    return this.colors.accent;
  }

  private getUiCalloutBg(tone: string): string {
    if (tone === 'success' || tone === 'ok' || tone === 'done') {
      return this.colors.successSoft;
    }
    if (tone === 'warning' || tone === 'warn' || tone === 'caution') {
      return this.colors.warningSoft;
    }
    if (tone === 'danger' || tone === 'error') {
      return this.colors.dangerSoft;
    }
    return this.colors.accentSoft;
  }

  private getUiStatPairs(blockIdx: number): UiStatPair[] {
    const card: ParsedUiCard = this.getUiCard(blockIdx);
    const pairs: UiStatPair[] = [];
    for (let i: number = 0; i < card.statItems.length; i += 2) {
      const p: UiStatPair = new UiStatPair();
      p.index = i;
      p.left = card.statItems[i];
      p.right = (i + 1 < card.statItems.length) ? card.statItems[i + 1] : null;
      pairs.push(p);
    }
    return pairs;
  }

  private getTableColWidth(headers: string[], rows: string[][], colIdx: number): number {
    let maxChars: number = 4;
    if (colIdx >= 0 && colIdx < headers.length) {
      const hLen: number = headers[colIdx].length;
      if (hLen > maxChars) {
        maxChars = hLen;
      }
    }
    const maxSampleRows: number = rows.length < 20 ? rows.length : 20;
    for (let r: number = 0; r < maxSampleRows; r++) {
      if (colIdx >= 0 && colIdx < rows[r].length) {
        const cLen: number = rows[r][colIdx].length;
        if (cLen > maxChars) {
          maxChars = cLen;
        }
      }
    }
    const est: number = maxChars * 12 + 24;
    if (est < 92) {
      return 92;
    }
    if (est > 210) {
      return 210;
    }
    return est;
  }

  private getTableRowCell(row: string[], colIdx: number): string {
    if (colIdx < 0 || colIdx >= row.length) {
      return '';
    }
    return row[colIdx];
  }

  private isStepDone(status: string): boolean {
    return status === 'done' || status === 'completed' || status === 'success';
  }

  private isStepRunning(status: string): boolean {
    return status === 'running' || status === 'active' || status === 'in_progress';
  }

  private getStepCircleBg(status: string): string {
    if (this.isStepDone(status)) {
      return this.colors.successSoft;
    }
    if (this.isStepRunning(status)) {
      return this.colors.accentSoft;
    }
    return this.colors.bg;
  }

  private getStepCircleFg(status: string): string {
    if (this.isStepDone(status)) {
      return this.colors.success;
    }
    if (this.isStepRunning(status)) {
      return this.colors.accent;
    }
    return this.colors.faint;
  }

  private getBlock(idx: number): MarkdownBlock | null {
    if (idx < 0 || idx >= this.parsed.blocks.length) {
      return null;
    }
    return this.parsed.blocks[idx];
  }

  private getBlockType(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdxOrZero(idx));
    return b !== null ? b.type : 'paragraph';
  }

  private getBlockLevel(idx: number): number {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.level : 1;
  }

  private getBlockText(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.text : '';
  }

  private getBlockLanguage(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null || b.language.length === 0) {
      return '代码';
    }
    return b.language;
  }

  private getBlockItems(idx: number): string[] {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.items : [];
  }

  private getBlockListItem(blockIdx: number, liIdx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b === null || liIdx < 0 || liIdx >= b.items.length) {
      return '';
    }
    return b.items[liIdx];
  }

  private getBlockMediaUrl(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaUrl : '';
  }

  private getBlockMediaAlt(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaAlt : '';
  }

  private getBlockMediaKind(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaKind : 'file';
  }

  private getBlockFilename(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null) {
      return '附件';
    }
    return b.filename.length > 0 ? b.filename : '附件';
  }

  private getCleanCopyText(): string {
    if (this.parsed.copyableMarkdown.trim().length > 0) {
      return this.parsed.copyableMarkdown.trim();
    }
    if (this.parsed.cleanedMarkdown.trim().length > 0) {
      return this.parsed.cleanedMarkdown.trim();
    }
    return this.itemMsg.text;
  }

  private isServiceRestartError(): boolean {
    return isServiceRestartCode(this.itemMsg.errorCode);
  }

  private isCompactInProgressError(): boolean {
    return isCompactInProgressCode(this.itemMsg.errorCode);
  }

  private isThinkingExpanded(): boolean {
    const defaultOpen: boolean = this.itemMsg.streaming && this.itemMsg.text.trim().length === 0;
    return this.thinkingToggled ? !defaultOpen : defaultOpen;
  }

  private toggleThinking(): void {
    triggerLightTap();
    this.thinkingToggled = !this.thinkingToggled;
  }

  private getThinkingHeaderTitle(): string {
    if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
      return '正在思考…';
    }
    if (this.itemMsg.thinkingDurationMs > 0) {
      const sec: string = (this.itemMsg.thinkingDurationMs / 1000).toFixed(1);
      return '已思考 ' + sec + 's';
    }
    return '思考过程';
  }

  private hasAnyRunningTool(): boolean {
    for (let i: number = 0; i < this.itemMsg.tools.length; i++) {
      if (this.itemMsg.tools[i].running) {
        return true;
      }
    }
    return false;
  }

  private getTotalWorkDurationSec(): number {
    let totalMs: number = 0;
    for (let i: number = 0; i < this.itemMsg.tools.length; i++) {
      if (this.itemMsg.tools[i].durationMs > 0) {
        totalMs += this.itemMsg.tools[i].durationMs;
      }
    }
    if (totalMs <= 0 && this.itemMsg.thinkingDurationMs > 0) {
      totalMs = this.itemMsg.thinkingDurationMs;
    }
    return totalMs > 0 ? Math.max(1, Math.round(totalMs / 1000)) : 0;
  }

  private getMergedToolsHeadline(): string {
    const tools: ToolItem[] = this.itemMsg.tools;
    if (tools.length === 0) {
      return '';
    }
    if (this.hasAnyRunningTool()) {
      for (let i: number = tools.length - 1; i >= 0; i--) {
        if (tools[i].running) {
          const action: string = humanizeToolActionLabel(tools[i].toolName, tools[i].summary, tools[i].inputPreview);
          if (action.length > 0 && action !== '辅助处理') {
            return '正在' + action + '…';
          }
        }
      }
      return '正在执行步骤…';
    }

    const uniqueNames: string[] = [];
    for (let i: number = 0; i < tools.length; i++) {
      const label: string = humanizeToolActionLabel(tools[i].toolName, tools[i].summary, tools[i].inputPreview);
      let exists: boolean = false;
      for (let j: number = 0; j < uniqueNames.length; j++) {
        if (uniqueNames[j] === label) {
          exists = true;
          break;
        }
      }
      if (!exists) {
        uniqueNames.push(label);
      }
    }
    const durSec: number = this.getTotalWorkDurationSec();
    const prefix: string = durSec > 0 ? ('已工作 ' + durSec.toString() + 's') : '已完成';
    if (uniqueNames.length === 0) {
      return prefix + ' · 共 ' + tools.length.toString() + ' 项';
    }
    const shown: string = uniqueNames.length <= 2
      ? uniqueNames.join('、')
      : (uniqueNames[0] + '、' + uniqueNames[1]);
    if (tools.length > uniqueNames.length || uniqueNames.length > 2) {
      return prefix + ' · ' + shown + ' 等 ' + tools.length.toString() + ' 项';
    }
    return prefix + ' · ' + shown;
  }

  private getToolStepLabel(t: ToolItem): string {
    return humanizeToolStepDetail(t.toolName, t.summary, t.inputPreview);
  }

  private getToolStepStatus(t: ToolItem): string {
    return humanizeToolStatus(t.running, t.isError);
  }

  private getToolItemKey(tool: ToolItem, idx: number): string {
    const bid: string = tool.blockId.length > 0 ? tool.blockId : idx.toString();
    return this.msgKey + '_t_' + bid + '_' + (tool.running ? '1' : '0') + '_' + (tool.isError ? 'e' : 'o');
  }

  private copyTextToPasteboard(blockKey: string, text: string): void {
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      this.copiedBlockKey = blockKey;
      if (this.copyResetTimer !== -1) {
        clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = -1;
        this.copiedBlockKey = '';
      }, 1500);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const tip: string = e.message !== undefined && e.message.length > 0 ? '复制失败' : '复制失败';
      promptAction.showToast({ message: tip, duration: 1500 });
    }
  }

  private getFriendlyErrorBody(): string {
    return humanizeError(0, this.itemMsg.errorCode, this.itemMsg.errorMessage);
  }

  private getOptionGroupKey(groupIndex: number): string {
    return this.msgKey + '_og_' + groupIndex.toString();
  }

  private getOptionChoiceKey(groupKey: string, label: string): string {
    return groupKey + '::' + label;
  }

  private isOptionGroupSubmitted(groupKey: string): boolean {
    for (let i: number = 0; i < this.submittedOptionGroupKeys.length; i++) {
      if (this.submittedOptionGroupKeys[i] === groupKey) {
        return true;
      }
    }
    return false;
  }

  private isOptionSelected(groupKey: string, label: string): boolean {
    const target: string = this.getOptionChoiceKey(groupKey, label);
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      if (this.selectedOptionKeys[i] === target) {
        return true;
      }
    }
    return false;
  }

  private getSelectedLabelsForGroup(groupKey: string): string[] {
    const prefix: string = groupKey + '::';
    const result: string[] = [];
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const item: string = this.selectedOptionKeys[i];
      if (item.indexOf(prefix) === 0) {
        result.push(item.substring(prefix.length));
      }
    }
    return result;
  }

  private toggleOptionChoice(groupKey: string, multi: boolean, label: string): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    triggerLightTap();
    const target: string = this.getOptionChoiceKey(groupKey, label);
    const prefix: string = groupKey + '::';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const cur: string = this.selectedOptionKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Replace single choice
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.selectedOptionKeys = next;
  }

  private submitOptionGroup(groupKey: string, group: OptionGroup): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    const labels: string[] = this.getSelectedLabelsForGroup(groupKey);
    if (labels.length === 0) {
      return;
    }
    triggerConfirmTap();
    const nextSubmitted: string[] = this.submittedOptionGroupKeys.slice();
    nextSubmitted.push(groupKey);
    this.submittedOptionGroupKeys = nextSubmitted;
    const answerText: string = group.question.trim().length > 0
      ? group.question.trim() + '：' + labels.join('、')
      : labels.join('、');
    this.onSendMessage(answerText, []);
  }

  private getPermAnswerEntryKey(requestId: string, question: string, label: string): string {
    return requestId + '||' + question + '||' + label;
  }

  private isPermAnswerSelected(requestId: string, question: string, label: string): boolean {
    const key: string = this.getPermAnswerEntryKey(requestId, question, label);
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      if (this.permAnswerKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private togglePermAnswer(requestId: string, question: string, multi: boolean, label: string): void {
    triggerLightTap();
    const target: string = this.getPermAnswerEntryKey(requestId, question, label);
    const prefix: string = requestId + '||' + question + '||';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      const cur: string = this.permAnswerKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Single choice replace
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.permAnswerKeys = next;
    if (!multi) {
      const otherKey: string = this.getPermOtherKey(requestId, question);
      const nextOther: string[] = [];
      for (let k: number = 0; k < this.permOtherOpenKeys.length; k++) {
        if (this.permOtherOpenKeys[k] !== otherKey) {
          nextOther.push(this.permOtherOpenKeys[k]);
        }
      }
      if (nextOther.length !== this.permOtherOpenKeys.length) {
        this.permOtherOpenKeys = nextOther;
      }
    }
  }

  private getPermOtherKey(requestId: string, question: string): string {
    return requestId + '||' + question;
  }

  private isPermOtherOpen(requestId: string, question: string): boolean {
    const key: string = this.getPermOtherKey(requestId, question);
    for (let i: number = 0; i < this.permOtherOpenKeys.length; i++) {
      if (this.permOtherOpenKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private togglePermOther(requestId: string, question: string, multi: boolean): void {
    triggerLightTap();
    const key: string = this.getPermOtherKey(requestId, question);
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.permOtherOpenKeys.length; i++) {
      if (this.permOtherOpenKeys[i] === key) {
        existed = true;
      } else {
        next.push(this.permOtherOpenKeys[i]);
      }
    }
    if (!existed) {
      next.push(key);
      if (!multi) {
        const prefix: string = requestId + '||' + question + '||';
        const pruned: string[] = [];
        for (let j: number = 0; j < this.permAnswerKeys.length; j++) {
          if (this.permAnswerKeys[j].indexOf(prefix) !== 0) {
            pruned.push(this.permAnswerKeys[j]);
          }
        }
        this.permAnswerKeys = pruned;
      }
    }
    this.permOtherOpenKeys = next;
  }

  private getPermCustomText(requestId: string, question: string): string {
    if (this.permCustomTick < 0) {
      return '';
    }
    const key: string = this.getPermOtherKey(requestId, question);
    const val: string | undefined = this.permCustomInputs.get(key);
    return val !== undefined ? val : '';
  }

  private setPermCustomText(requestId: string, question: string, value: string): void {
    const key: string = this.getPermOtherKey(requestId, question);
    this.permCustomInputs.set(key, value);
    this.permCustomTick += 1;
  }

  private buildPermAnswerMap(perm: PermissionRequestItem): Map<string, string> {
    const map: Map<string, string> = new Map<string, string>();
    for (let qIdx: number = 0; qIdx < perm.questions.length; qIdx++) {
      const q: OptionGroup = perm.questions[qIdx];
      const prefix: string = perm.requestId + '||' + q.question + '||';
      const chosen: string[] = [];
      for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
        const entry: string = this.permAnswerKeys[i];
        if (entry.indexOf(prefix) === 0) {
          chosen.push(entry.substring(prefix.length));
        }
      }
      const customVal: string = this.getPermCustomText(perm.requestId, q.question).trim();
      if (customVal.length > 0 && this.isPermOtherOpen(perm.requestId, q.question)) {
        chosen.push(customVal);
      }
      if (chosen.length > 0) {
        map.set(q.question, chosen.join(', '));
      }
    }
    return map;
  }

  @Builder
  ChoiceIndicatorBuilder(selected: boolean, multi: boolean) {
    Stack({ alignContent: Alignment.Center }) {
      if (multi) {
        Column()
          .width(18)
          .height(18)
          .borderRadius(5)
          .backgroundColor(selected ? this.colors.accent : Color.Transparent)
          .border({ width: 1.5, color: selected ? this.colors.accent : this.colors.borderControl })
        if (selected) {
          Image($r('app.media.ic_nav_check'))
            .width(12)
            .height(12)
            .fillColor('#FFFFFF')
        }
      } else {
        Circle()
          .width(18)
          .height(18)
          .fill(Color.Transparent)
          .stroke(selected ? this.colors.accent : this.colors.borderControl)
          .strokeWidth(1.5)
        if (selected) {
          Circle()
            .width(9)
            .height(9)
            .fill(this.colors.accent)
        }
      }
    }
    .width(18)
    .height(18)
  }

  private getVideoCoverGradientColors(): Array<[ResourceColor, number]> {
    const stops: Array<[ResourceColor, number]> = [
      ['#1E293B', 0.0],
      ['#0F172A', 1.0]
    ];
    return stops;
  }

  private getCodeFadeGradientColors(): Array<[ResourceColor, number]> {
    const stops: Array<[ResourceColor, number]> = [
      ['#00000000', 0.0],
      [this.colors.code, 0.78],
      [this.colors.code, 1.0]
    ];
    return stops;
  }

  @Builder
  VideoCoverCardBuilder(rawUrl: string, filename: string) {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .aspectRatio(16 / 9)
        .linearGradient({
          angle: 135,
          colors: this.getVideoCoverGradientColors()
        })

      // Center play circle button
      Stack({ alignContent: Alignment.Center }) {
        if (this.openingMediaUrl === rawUrl.trim()) {
          LoadingProgress()
            .width(20)
            .height(20)
            .color('#FFFFFF')
        } else {
          Text('▶')
            .fontSize(17)
            .fontColor('#FFFFFF')
            .margin({ left: 2 })
        }
      }
      .width(48)
      .height(48)
      .borderRadius(24)
      .backgroundColor('#66000000')
      .border({ width: 1, color: '#4DFFFFFF' })

      // Bottom filename + 视频 badge overlay
      Row({ space: 8 }) {
        Text(filename.length > 0 ? filename : '视频附件')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor('#F5F5F4')
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        Text('视频')
          .fontSize(10.5)
          .fontWeight(FontWeight.Medium)
          .fontColor('#E2E8F0')
          .padding({ left: 7, right: 7, top: 2, bottom: 2 })
          .borderRadius(999)
          .backgroundColor('#55000000')
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .position({ x: 0, y: '100%' })
      .translate({ y: -36 })
      .backgroundColor('#66000000')
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .constraintSize({ maxWidth: 340 })
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .clip(true)
    .onClick(() => {
      this.openSignedMediaFile(rawUrl, filename, 'video');
    })
  }

  @Builder
  AudioInlineCardBuilder(rawUrl: string, filename: string, sizeBytes: number) {
    Row({ space: 10 }) {
      Stack({ alignContent: Alignment.Center }) {
        if (this.openingMediaUrl === rawUrl.trim()) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.colors.accent)
        } else {
          Text(this.isAudioUrlPlaying(rawUrl) && !this.playingAudioPaused ? '❚❚' : '▶')
            .fontSize(this.isAudioUrlPlaying(rawUrl) && !this.playingAudioPaused ? 11 : 13)
            .fontColor(this.colors.accent)
            .margin({ left: this.isAudioUrlPlaying(rawUrl) && !this.playingAudioPaused ? 0 : 2 })
        }
      }
      .width(36)
      .height(36)
      .borderRadius(18)
      .backgroundColor(this.colors.accentSoft)

      Column({ space: 5 }) {
        Text(filename.length > 0 ? filename : '音频附件')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')

        Progress({ value: this.getAudioProgressPercent(rawUrl), total: 100, type: ProgressType.Linear })
          .width('100%')
          .height(3)
          .color(this.colors.accent)
          .backgroundColor(this.colors.hover)

        Text(this.getAudioTimeSubtitle(rawUrl, sizeBytes))
          .fontSize(11)
          .fontColor(this.colors.faint)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .constraintSize({ maxWidth: 340 })
    .padding({ left: 11, right: 12, top: 10, bottom: 10 })
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .alignItems(VerticalAlign.Center)
    .onClick(() => {
      this.openSignedMediaFile(rawUrl, filename, 'audio');
    })
  }

  @Builder
  MediaAttachmentsBuilder(alignEnd: boolean) {
    Column({ space: 8 }) {
      ForEach(this.itemMsg.media, (att: MediaAttachment, idx: number) => {
        if (isImageAttachment(att)) {
          Stack({ alignContent: Alignment.Center }) {
            if (this.getSignedImageUrl(att.url).length > 0) {
              Image(this.getSignedImageUrl(att.url))
                .width(144)
                .height(144)
                .objectFit(ImageFit.Cover)
                .borderRadius(12)
                .onError(() => {
                  this.handleSignedImageLoadError(att.url);
                })
                .onClick(() => {
                  triggerLightTap();
                  this.onPreviewImage(this.getSignedImageUrl(att.url), att.filename);
                })
            } else {
              Column({ space: 6 }) {
                LoadingProgress()
                  .width(20)
                  .height(20)
                  .color(this.colors.accent)
                Text(att.filename.length > 0 ? att.filename : '加载图片…')
                  .fontSize(11)
                  .fontColor(this.colors.faint)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 120 })
              }
              .width(144)
              .height(144)
              .justifyContent(FlexAlign.Center)
              .alignItems(HorizontalAlign.Center)
              .backgroundColor(this.colors.surface)
            }
          }
          .width(144)
          .height(144)
          .borderRadius(12)
          .border({ width: 1, color: this.colors.border })
          .clip(true)
        } else if (isVideoAttachment(att)) {
          this.VideoCoverCardBuilder(att.url, att.filename)
        } else if (isAudioAttachment(att)) {
          this.AudioInlineCardBuilder(att.url, att.filename, att.size)
        } else {
          Row({ space: 8 }) {
            Stack({ alignContent: Alignment.Center }) {
              Image($r('app.media.ic_nav_file'))
                .width(15)
                .height(15)
                .fillColor(this.colors.accent)
            }
            .width(28)
            .height(28)
            .borderRadius(7)
            .backgroundColor(this.colors.accentSoft)

            Column({ space: 1 }) {
              Text(att.filename.length > 0 ? att.filename : '附件')
                .fontSize(12.5)
                .fontColor(this.colors.fg)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 180 })
              Text(formatFileSize(att.size).length > 0 ? formatFileSize(att.size) + ' · 点击打开' : '点击打开或下载')
                .fontSize(10.5)
                .fontColor(this.colors.faint)
            }
            .alignItems(HorizontalAlign.Start)

            if (this.openingMediaUrl === att.url.trim()) {
              LoadingProgress()
                .width(14)
                .height(14)
                .color(this.colors.accent)
            } else {
              Image($r('app.media.ic_nav_external'))
                .width(13)
                .height(13)
                .fillColor(this.colors.faint)
            }
          }
          .padding({ left: 8, right: 10, top: 6, bottom: 6 })
          .backgroundColor(this.colors.surface)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.border })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.openSignedMediaFile(att.url, att.filename, att.kind);
          })
        }
      }, (att: MediaAttachment, idx: number) => this.msgKey + '_att_' + idx.toString() + '_' + att.url + '_' + att.filename + '_' + this.signedMediaTick.toString() + '_' + (this.isAudioUrlPlaying(att.url) ? 'p' : 'i'))
    }
    .width('100%')
    .alignItems(alignEnd ? HorizontalAlign.End : HorizontalAlign.Start)
  }

  @Builder
  RichInlineTextBuilder(rawText: string, fontSize: number, fontColor: string, lineHeight: number, baseBold: boolean) {
    Text() {
      ForEach(this.getInlineSpans(rawText), (sp: InlineSpan, spIdx: number) => {
        if (sp.linkUrl.length > 0) {
          Span(sp.text)
            .fontColor(this.colors.accent)
            .fontWeight(sp.bold || baseBold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(sp.italic ? FontStyle.Italic : FontStyle.Normal)
            .decoration({
              type: sp.strike ? TextDecorationType.LineThrough : TextDecorationType.Underline,
              color: this.colors.accent
            })
            .onClick(() => {
              this.handleInlineLinkClick(sp.linkUrl);
            })
        } else if (sp.code) {
          Span(' ' + sp.text + ' ')
            .fontFamily('monospace')
            .fontSize(fontSize > 2 ? fontSize - 1.5 : fontSize)
            .fontColor(this.colors.accentStrong)
            .textBackgroundStyle({ color: this.colors.code, radius: 4 })
        } else if (sp.math) {
          Span(' ' + sp.text + ' ')
            .fontStyle(FontStyle.Italic)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .textBackgroundStyle({ color: this.colors.code, radius: 4 })
        } else {
          Span(sp.text)
            .fontColor(fontColor)
            .fontWeight(sp.bold || baseBold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(sp.italic ? FontStyle.Italic : FontStyle.Normal)
            .decoration({
              type: sp.strike ? TextDecorationType.LineThrough : TextDecorationType.None,
              color: fontColor
            })
        }
      }, (sp: InlineSpan, spIdx: number) => spIdx.toString() + '_' + sp.text + '_' + (sp.bold ? 'b' : '') + (sp.italic ? 'i' : '') + (sp.code ? 'c' : '') + (sp.math ? 'm' : '') + (sp.strike ? 's' : '') + sp.linkUrl)
    }
    .fontSize(fontSize)
    .fontColor(fontColor)
    .lineHeight(lineHeight)
    .width('100%')
    .copyOption(CopyOptions.LocalDevice)
  }

  @Builder
  MarkdownTableBuilder(headers: string[], rows: string[][], keyPrefix: string) {
    Scroll() {
      Column({ space: 0 }) {
        if (headers.length > 0) {
          Row({ space: 0 }) {
            ForEach(headers, (hText: string, colIdx: number) => {
              Column() {
                this.RichInlineTextBuilder(hText, 13, this.colors.fg, 19, true)
              }
              .width(this.getTableColWidth(headers, rows, colIdx))
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .border({
                width: { right: colIdx < headers.length - 1 ? 0.5 : 0 },
                color: this.colors.border
              })
              .alignItems(HorizontalAlign.Start)
            }, (hText: string, colIdx: number) => keyPrefix + '_th_' + colIdx.toString() + '_' + hText)
          }
          .backgroundColor(this.colors.surface)
          .border({ width: { bottom: 1 }, color: this.colors.borderStrong })
          .alignItems(VerticalAlign.Top)
        }

        ForEach(rows, (row: string[], rowIdx: number) => {
          Row({ space: 0 }) {
            ForEach(headers.length > 0 ? headers : row, (_cellMarker: string, colIdx: number) => {
              Column() {
                this.RichInlineTextBuilder(this.getTableRowCell(row, colIdx), 13, this.colors.fg, 19, false)
              }
              .width(this.getTableColWidth(headers, rows, colIdx))
              .padding({ left: 10, right: 10, top: 7, bottom: 7 })
              .border({
                width: { right: colIdx < (headers.length > 0 ? headers.length : row.length) - 1 ? 0.5 : 0 },
                color: this.colors.border
              })
              .alignItems(HorizontalAlign.Start)
            }, (_cellMarker: string, colIdx: number) => keyPrefix + '_td_' + rowIdx.toString() + '_' + colIdx.toString() + '_' + this.getTableRowCell(row, colIdx))
          }
          .backgroundColor(rowIdx % 2 === 1 ? this.colors.surface : this.colors.bg)
          .border({
            width: { bottom: rowIdx < rows.length - 1 ? 0.5 : 0 },
            color: this.colors.border
          })
          .alignItems(VerticalAlign.Top)
        }, (row: string[], rowIdx: number) => keyPrefix + '_tr_' + rowIdx.toString() + '_' + row.join('|'))
      }
      .borderRadius(10)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    }
    .width('100%')
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
  }

  @Builder
  UiCardBlockBuilder(blockIdx: number) {
    if (this.getUiCard(blockIdx).kind === 'streaming_placeholder') {
      Row({ space: 8 }) {
        LoadingProgress()
          .width(15)
          .height(15)
          .color(this.colors.accent)
        Text('正在生成交互视图…')
          .fontSize(13)
          .fontColor(this.colors.muted)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 11, bottom: 11 })
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
    } else if (this.getUiCard(blockIdx).kind === 'browser_handoff') {
      Column({ space: 10 }) {
        Row({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_compass'))
              .width(16)
              .height(16)
              .fillColor(this.colors.accent)
          }
          .width(30)
          .height(30)
          .borderRadius(8)
          .backgroundColor(this.colors.accentSoft)

          Column({ space: 2 }) {
            Text(this.getUiCard(blockIdx).title)
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.getUiCard(blockIdx).subtitle.length > 0) {
              Text(this.getUiCard(blockIdx).subtitle)
                .fontSize(11.5)
                .fontColor(this.colors.faint)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          if (this.isHandoffContinued(blockIdx)) {
            Text('已完成')
              .fontSize(11)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.success)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(999)
              .backgroundColor(this.colors.successSoft)
          }
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        // HTTPS lock URL slot
        if (this.getUiCard(blockIdx).handoffUrl.length > 0) {
          Row({ space: 6 }) {
            Text(this.getUiCard(blockIdx).handoffIsHttps ? 'HTTPS' : 'HTTP')
              .fontSize(10)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.getUiCard(blockIdx).handoffIsHttps ? this.colors.success : this.colors.warning)
              .padding({ left: 5, right: 5, top: 1.5, bottom: 1.5 })
              .borderRadius(4)
              .backgroundColor(this.getUiCard(blockIdx).handoffIsHttps ? this.colors.successSoft : this.colors.warningSoft)

            Text() {
              Span(this.getUiCard(blockIdx).handoffHost)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
              if (this.getUiCard(blockIdx).handoffPath.length > 0) {
                Span(this.getUiCard(blockIdx).handoffPath)
                  .fontColor(this.colors.faint)
              }
            }
            .fontSize(12)
            .fontFamily('monospace')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)
          }
          .width('100%')
          .padding({ left: 10, right: 10, top: 8, bottom: 8 })
          .backgroundColor(this.colors.bg)
          .borderRadius(9)
          .border({ width: 1, color: this.colors.border })
          .alignItems(VerticalAlign.Center)
        }

        Text(this.getUiCard(blockIdx).handoffReason)
          .fontSize(13)
          .lineHeight(20)
          .fontColor(this.colors.muted)
          .width('100%')

        // Side-by-side dual action buttons: 放大并接管浏览器 + 交还并继续
        Row({ space: 8 }) {
          Row({ space: 5 }) {
            Image($r('app.media.ic_nav_external'))
              .width(13)
              .height(13)
              .fillColor(this.colors.primaryFg)
            Text(this.getUiCard(blockIdx).handoffActionLabel)
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .layoutWeight(1)
          .height(38)
          .padding({ left: 10, right: 10 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.primary)
          .borderRadius(9)
          .onClick(() => {
            triggerConfirmTap();
            const target: string = this.getUiCard(blockIdx).handoffUrl.length > 0
              ? this.getUiCard(blockIdx).handoffUrl
              : this.getInteractiveViewRoute();
            this.onOpenExploreRoute(target, '接管浏览器');
          })

          Row({ space: 5 }) {
            Image($r('app.media.ic_nav_check'))
              .width(13)
              .height(13)
              .fillColor(this.isHandoffContinued(blockIdx) ? this.colors.success : this.colors.fg)
            Text(this.isHandoffContinued(blockIdx)
              ? '已通知继续'
              : this.getUiCard(blockIdx).handoffContinueLabel)
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.isHandoffContinued(blockIdx) ? this.colors.success : this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .layoutWeight(1)
          .height(38)
          .padding({ left: 10, right: 10 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.isHandoffContinued(blockIdx) ? this.colors.successSoft : this.colors.surface)
          .borderRadius(9)
          .border({
            width: 1,
            color: this.isHandoffContinued(blockIdx) ? this.colors.success : this.colors.borderStrong
          })
          .opacity(this.chatStreaming ? 0.5 : 1)
          .onClick(() => {
            this.markHandoffContinued(blockIdx, this.getUiCard(blockIdx).handoffContinuePrompt);
          })
        }
        .width('100%')
      }
      .width('100%')
      .padding(14)
      .backgroundColor(this.colors.surface)
      .borderRadius(14)
      .border({ width: 1, color: this.colors.iuiBlueBorder })
      .shadow({
        radius: this.colors.dark ? 0 : 10,
        color: this.colors.shadowSoft,
        offsetX: 0,
        offsetY: this.colors.dark ? 0 : 2
      })
    } else if (this.getUiCard(blockIdx).kind === 'approval') {
      // Pure 1vp bordered .oc-iui-card confirmation card (strictly zero 3vp left thick bar)
      Column({ space: 10 }) {
        Row({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_bell'))
              .width(15)
              .height(15)
              .fillColor(this.colors.warning)
          }
          .width(30)
          .height(30)
          .borderRadius(8)
          .backgroundColor(this.colors.warningSoft)

          Column({ space: 2 }) {
            Text(this.getUiCard(blockIdx).title)
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.fg)
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.getUiCard(blockIdx).subtitle.length > 0) {
              Text(this.getUiCard(blockIdx).subtitle)
                .fontSize(11.5)
                .fontColor(this.colors.faint)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          if (this.getApprovalStatusLabel(blockIdx).length > 0) {
            Text(this.getApprovalStatusLabel(blockIdx))
              .fontSize(11)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.isApprovalApproved(blockIdx)
                ? this.colors.success
                : (this.isApprovalSettled(blockIdx) ? this.colors.faint : this.colors.warning))
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(999)
              .backgroundColor(this.isApprovalApproved(blockIdx)
                ? this.colors.successSoft
                : (this.isApprovalSettled(blockIdx) ? this.colors.hover : this.colors.warningSoft))
          }
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        if (
          this.getUiCard(blockIdx).approvalTicketId.length > 0 ||
          this.getUiCard(blockIdx).approvalRiskLevel.length > 0
        ) {
          Row({ space: 6 }) {
            if (this.getUiCard(blockIdx).approvalTicketId.length > 0) {
              Text(this.getUiCard(blockIdx).approvalTicketId)
                .fontSize(11)
                .fontFamily('monospace')
                .fontColor(this.colors.muted)
                .padding({ left: 7, right: 7, top: 2.5, bottom: 2.5 })
                .borderRadius(6)
                .backgroundColor(this.colors.bg)
                .border({ width: 0.5, color: this.colors.border })
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
            if (this.getUiCard(blockIdx).approvalRiskLevel.length > 0) {
              Text(this.getApprovalRiskLabel(this.getUiCard(blockIdx).approvalRiskLevel))
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.isApprovalHighRisk(this.getUiCard(blockIdx).approvalRiskLevel)
                  ? this.colors.danger
                  : this.colors.warning)
                .padding({ left: 7, right: 7, top: 2.5, bottom: 2.5 })
                .borderRadius(6)
                .backgroundColor(this.isApprovalHighRisk(this.getUiCard(blockIdx).approvalRiskLevel)
                  ? this.colors.dangerSoft
                  : this.colors.warningSoft)
                .maxLines(1)
            }
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
        }

        if (this.getUiCard(blockIdx).body.length > 0) {
          Text(this.getUiCard(blockIdx).body)
            .fontSize(13)
            .lineHeight(20)
            .fontColor(this.colors.muted)
            .width('100%')
        }

        if (this.isSystemActionCard(blockIdx)) {
          if (!isApprovalStatusSettled('', this.getUiCard(blockIdx).approvalStatus)) {
            Row({ space: 8 }) {
              Text('刷新状态')
                .layoutWeight(1)
                .height(38)
                .textAlign(TextAlign.Center)
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .backgroundColor(this.colors.surface)
                .borderRadius(9)
                .border({ width: 1, color: this.colors.borderStrong })
                .onClick(() => {
                  triggerLightTap();
                  promptAction.showToast({ message: '请下拉刷新会话以核对最新执行状态', duration: 2000 });
                })

              Text('前往网页端确认')
                .layoutWeight(1)
                .height(38)
                .textAlign(TextAlign.Center)
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.primaryFg)
                .backgroundColor(this.colors.primary)
                .borderRadius(9)
                .onClick(() => {
                  triggerConfirmTap();
                  const card: ParsedUiCard = this.getUiCard(blockIdx);
                  const target: string = card.handoffUrl.length > 0
                    ? card.handoffUrl
                    : this.getInteractiveViewRoute();
                  const title: string = card.title.length > 0 ? card.title : '系统操作确认';
                  this.onOpenExploreRoute(target, title);
                })
            }
            .width('100%')
            .margin({ top: 2 })
          } else {
            Row({ space: 6 }) {
              Text(this.getApprovalStatusLabel(blockIdx))
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.faint)
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)
          }
        } else if (!this.isApprovalSettled(blockIdx)) {
          Row({ space: 8 }) {
            Text(this.getUiCard(blockIdx).approvalRejectLabel)
              .layoutWeight(1)
              .height(38)
              .textAlign(TextAlign.Center)
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .backgroundColor(this.colors.surface)
              .borderRadius(9)
              .border({ width: 1, color: this.colors.borderStrong })
              .opacity(this.chatStreaming ? 0.5 : 1)
              .onClick(() => {
                this.submitApprovalDecision(blockIdx, false);
              })

            Text(this.getUiCard(blockIdx).approvalApproveLabel)
              .layoutWeight(1)
              .height(38)
              .textAlign(TextAlign.Center)
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
              .backgroundColor(this.colors.primary)
              .borderRadius(9)
              .opacity(this.chatStreaming ? 0.5 : 1)
              .onClick(() => {
                this.submitApprovalDecision(blockIdx, true);
              })
          }
          .width('100%')
          .margin({ top: 2 })

          if (this.getUiCard(blockIdx).handoffUrl.length > 0) {
            Row({ space: 4 }) {
              Text('前往完整确认页')
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
              Image($r('app.media.ic_nav_chevron_right'))
                .width(13)
                .height(13)
                .fillColor(this.colors.accent)
            }
            .width('100%')
            .height(32)
            .justifyContent(FlexAlign.Center)
            .alignItems(VerticalAlign.Center)
            .backgroundColor(this.colors.accentSoft)
            .borderRadius(8)
            .onClick(() => {
              triggerLightTap();
              const target: string = this.getUiCard(blockIdx).handoffUrl;
              const title: string = this.getUiCard(blockIdx).title.length > 0
                ? this.getUiCard(blockIdx).title
                : '确认详情';
              this.onOpenExploreRoute(target, title);
            })
          }
        } else {
          Row({ space: 6 }) {
            if (this.isApprovalApproved(blockIdx)) {
              Image($r('app.media.ic_nav_check'))
                .width(13)
                .height(13)
                .fillColor(this.colors.success)
            }
            Text(this.isApprovalApproved(blockIdx) ? '已批准执行' : this.getApprovalStatusLabel(blockIdx))
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.isApprovalApproved(blockIdx) ? this.colors.success : this.colors.faint)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
        }
      }
      .width('100%')
      .padding(14)
      .backgroundColor(this.colors.surface)
      .borderRadius(14)
      .border({ width: 1, color: this.colors.border })
      .shadow({
        radius: this.colors.dark ? 0 : 8,
        color: this.colors.shadowSoft,
        offsetX: 0,
        offsetY: this.colors.dark ? 0 : 1
      })
    } else if (this.getUiCard(blockIdx).kind === 'callout') {
      Column({ space: 6 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Row({ space: 6 }) {
            Circle()
              .width(6)
              .height(6)
              .fill(this.getUiCalloutAccent(this.getUiCard(blockIdx).tone))
            Text(this.getUiCard(blockIdx).title)
              .fontSize(13.5)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.getUiCalloutAccent(this.getUiCard(blockIdx).tone))
              .layoutWeight(1)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)
        }
        if (this.getUiCard(blockIdx).body.length > 0) {
          this.RichInlineTextBuilder(this.getUiCard(blockIdx).body, 13.5, this.colors.fg, 21, false)
        }
      }
      .width('100%')
      .padding({ left: 13, right: 13, top: 11, bottom: 11 })
      .backgroundColor(this.getUiCalloutBg(this.getUiCard(blockIdx).tone))
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'kv') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 0 }) {
          ForEach(this.getUiCard(blockIdx).kvItems, (kv: UiKvItem, kvIdx: number) => {
            Row({ space: 10 }) {
              Text(kv.label)
                .fontSize(12.5)
                .fontColor(this.colors.faint)
                .width(104)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(kv.value)
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .layoutWeight(1)
                .lineHeight(20)
                .copyOption(CopyOptions.LocalDevice)
            }
            .width('100%')
            .padding({ top: 7, bottom: 7 })
            .border({
              width: { bottom: kvIdx < this.getUiCard(blockIdx).kvItems.length - 1 ? 0.5 : 0 },
              color: this.colors.border
            })
            .alignItems(VerticalAlign.Top)
          }, (kv: UiKvItem, kvIdx: number) => this.msgKey + '_kv_' + blockIdx.toString() + '_' + kvIdx.toString() + '_' + kv.label)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'stats') {
      Column({ space: 10 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 8 }) {
          ForEach(this.getUiStatPairs(blockIdx), (pair: UiStatPair) => {
            Row({ space: 8 }) {
              Column({ space: 4 }) {
                Text(pair.left.label)
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(pair.left.value)
                  .fontSize(18)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.colors.fg)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                if (pair.left.delta.length > 0) {
                  Text(pair.left.delta)
                    .fontSize(11)
                    .fontColor(this.colors.accent)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              .padding(11)
              .backgroundColor(this.colors.bg)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.border })

              if (pair.right !== null) {
                Column({ space: 4 }) {
                  Text(pair.right.label)
                    .fontSize(11.5)
                    .fontColor(this.colors.faint)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  Text(pair.right.value)
                    .fontSize(18)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.colors.fg)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  if (pair.right.delta.length > 0) {
                    Text(pair.right.delta)
                      .fontSize(11)
                      .fontColor(this.colors.accent)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                .padding(11)
                .backgroundColor(this.colors.bg)
                .borderRadius(10)
                .border({ width: 1, color: this.colors.border })
              }
            }
            .width('100%')
          }, (pair: UiStatPair) => this.msgKey + '_stp_' + blockIdx.toString() + '_' + pair.index.toString() + '_' + pair.left.value)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'steps') {
      Column({ space: 10 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 10 }) {
          ForEach(this.getUiCard(blockIdx).stepItems, (st: UiStepItem, stIdx: number) => {
            Row({ space: 10 }) {
              Stack({ alignContent: Alignment.Center }) {
                Circle()
                  .width(22)
                  .height(22)
                  .fill(this.getStepCircleBg(st.status))
                  .stroke(this.colors.border)
                  .strokeWidth(1)
                if (this.isStepDone(st.status)) {
                  Image($r('app.media.ic_nav_check'))
                    .width(12)
                    .height(12)
                    .fillColor(this.colors.success)
                } else if (this.isStepRunning(st.status)) {
                  Circle()
                    .width(7)
                    .height(7)
                    .fill(this.colors.accent)
                } else {
                  Text((stIdx + 1).toString())
                    .fontSize(11)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.getStepCircleFg(st.status))
                }
              }
              .width(22)
              .height(22)
              .margin({ top: 1 })

              Column({ space: 2 }) {
                Text(st.title)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
                  .width('100%')
                if (st.desc.length > 0) {
                  Text(st.desc)
                    .fontSize(12.5)
                    .fontColor(this.colors.muted)
                    .lineHeight(18)
                    .width('100%')
                }
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width('100%')
            .alignItems(VerticalAlign.Top)
          }, (st: UiStepItem, stIdx: number) => this.msgKey + '_step_' + blockIdx.toString() + '_' + stIdx.toString() + '_' + st.title)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'cards') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        ForEach(this.getUiCard(blockIdx).cardItems, (sc: UiSubCardItem, scIdx: number) => {
          Column({ space: 4 }) {
            Row({ space: 8 }) {
              Text(sc.title)
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .layoutWeight(1)
              if (sc.badge.length > 0) {
                Text(sc.badge)
                  .fontSize(11)
                  .fontColor(this.colors.accent)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .backgroundColor(this.colors.accentSoft)
                  .borderRadius(4)
              }
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)

            if (sc.desc.length > 0) {
              Text(sc.desc)
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
            }
          }
          .width('100%')
          .padding(11)
          .backgroundColor(this.colors.bg)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.border })
          .alignItems(HorizontalAlign.Start)
        }, (sc: UiSubCardItem, scIdx: number) => this.msgKey + '_sc_' + blockIdx.toString() + '_' + scIdx.toString() + '_' + sc.title)
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'table') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        this.MarkdownTableBuilder(
          this.getUiCard(blockIdx).tableHeaders,
          this.getUiCard(blockIdx).tableRows,
          this.msgKey + '_uitbl_' + blockIdx.toString()
        )
      }
      .width('100%')
    } else {
      Column({ space: 10 }) {
        Row({ space: 10 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_compass'))
              .width(18)
              .height(18)
              .fillColor(this.colors.accent)
          }
          .width(34)
          .height(34)
          .borderRadius(10)
          .backgroundColor(this.colors.accentSoft)

          Column({ space: 2 }) {
            Text(this.getUiCard(blockIdx).title.length > 0 ? this.getUiCard(blockIdx).title : '交互视图')
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.getUiCard(blockIdx).subtitle.length > 0) {
              Text(this.getUiCard(blockIdx).subtitle)
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(17)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        Row({ space: 4 }) {
          Text('前往查看')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
          Image($r('app.media.ic_nav_chevron_right'))
            .width(14)
            .height(14)
            .fillColor(this.colors.accent)
        }
        .width('100%')
        .height(38)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(9)
        .onClick(() => {
          triggerLightTap();
          this.onOpenExploreRoute(
            this.getInteractiveViewRoute(),
            this.getUiCard(blockIdx).title.length > 0 ? this.getUiCard(blockIdx).title : '交互视图'
          );
        })
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    }
  }

  @Builder
  UserMessageBuilder() {
    Column({ space: 6 }) {
      if (this.itemMsg.media.length > 0) {
        this.MediaAttachmentsBuilder(true)
      }

      if (this.itemMsg.text.trim().length > 0) {
        Column() {
          Text(this.itemMsg.text)
            .fontSize(15)
            .fontColor(this.colors.fg)
            .lineHeight(24)
            .copyOption(CopyOptions.LocalDevice)
        }
        .constraintSize({ maxWidth: '82%' })
        .padding({ left: 14, right: 14, top: 10, bottom: 10 })
        .backgroundColor(this.colors.bubble)
        .borderRadius({ topLeft: 12, topRight: 12, bottomLeft: 12, bottomRight: 4 })
        .border({ width: 1, color: this.colors.border })
        .shadow({
          radius: this.colors.dark ? 0 : 8,
          color: this.colors.shadowSoft,
          offsetX: 0,
          offsetY: this.colors.dark ? 0 : 1
        })
        .gesture(
          LongPressGesture({ repeat: false, duration: 450 })
            .onAction(() => {
              triggerConfirmTap();
              this.onOpenMessageMenu(this.itemMsg, this.itemMsg.text);
            })
        )
      }

      if (this.itemMsg.status === 'sending') {
        Text('发送中…')
          .fontSize(11)
          .fontColor(this.colors.faint)
          .padding({ right: 4 })
      } else if (this.isCompactInProgressError()) {
        Text(this.getFriendlyErrorBody())
          .fontSize(12)
          .fontColor(this.colors.muted)
          .padding({ left: 9, right: 9, top: 4, bottom: 4 })
        if (this.itemMsg.status === 'error' && !this.chatStreaming) {
          Text('重新发送')
            .fontSize(12)
            .fontColor(this.colors.muted)
            .padding({ left: 9, right: 9, top: 4, bottom: 4 })
            .onClick(() => {
              triggerConfirmTap();
              this.onRetryUserMessage(this.itemMsg);
            })
        }
      } else if (this.itemMsg.status === 'error') {
        Text('发送失败 · 点击重发')
          .fontSize(11.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.danger)
          .padding({ left: 9, right: 9, top: 4, bottom: 4 })
          .backgroundColor(this.colors.dangerSoft)
          .borderRadius(999)
          .border({ width: 0.5, color: this.colors.danger })
          .onClick(() => {
            if (!this.chatStreaming) {
              triggerConfirmTap();
              this.onRetryUserMessage(this.itemMsg);
            }
          })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.End)
    .padding({ left: 16, right: 16 })
  }

  @Builder
  ThinkingDisclosureBuilder() {
    // Frameless Web-React ProcessDisclosure style for thinking
    Column({ space: 4 }) {
      Row({ space: 6 }) {
        if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
          LoadingProgress()
            .width(13)
            .height(13)
            .color(this.colors.accent)
        } else {
          Image($r('app.media.ic_nav_spark'))
            .width(13)
            .height(13)
            .fillColor(this.colors.faint)
        }

        Text(this.getThinkingHeaderTitle())
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })

        Image(this.isThinkingExpanded()
          ? $r('app.media.ic_nav_chevron_down')
          : $r('app.media.ic_nav_chevron_right'))
          .width(12)
          .height(12)
          .fillColor(this.colors.faint)
      }
      .padding({ left: 2, right: 6, top: 4, bottom: 4 })
      .borderRadius(8)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.toggleThinking();
      })

      if (this.isThinkingExpanded()) {
        Column() {
          Text(this.itemMsg.thinkingText)
            .fontSize(12.5)
            .fontColor(this.colors.muted)
            .lineHeight(20)
            .width('100%')
        }
        .width('100%')
        .margin({ left: 6 })
        .padding({ left: 12, top: 2, bottom: 4 })
        .border({ width: { left: 1 }, color: this.colors.railLine })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  ToolsSummaryCapsuleBuilder() {
    // Frameless Web-React ProcessDisclosure: zero outer white box; single lightweight row + 1vp vertical rail timeline
    Column({ space: 4 }) {
      Row({ space: 6 }) {
        if (this.hasAnyRunningTool()) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else {
          Stack({ alignContent: Alignment.Center }) {
            Circle()
              .width(15)
              .height(15)
              .fill(this.colors.successSoft)
            Image($r('app.media.ic_nav_check'))
              .width(10)
              .height(10)
              .fillColor(this.colors.success)
          }
          .width(15)
          .height(15)
        }

        Text(this.getMergedToolsHeadline())
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .constraintSize({ maxWidth: '84%' })

        Image(this.toolsExpanded
          ? $r('app.media.ic_nav_chevron_down')
          : $r('app.media.ic_nav_chevron_right'))
          .width(12)
          .height(12)
          .fillColor(this.colors.faint)
      }
      .padding({ left: 2, right: 6, top: 5, bottom: 5 })
      .borderRadius(8)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        triggerLightTap();
        this.toolsExpanded = !this.toolsExpanded;
      })

      if (this.toolsExpanded) {
        Column({ space: 8 }) {
          ForEach(this.itemMsg.tools, (tool: ToolItem) => {
            Row({ space: 8 }) {
              if (tool.running) {
                LoadingProgress()
                  .width(11)
                  .height(11)
                  .color(this.colors.accent)
              } else if (tool.isError) {
                Circle()
                  .width(5.5)
                  .height(5.5)
                  .fill(this.colors.warning)
                  .margin({ left: 2.5, right: 2.5 })
              } else {
                Circle()
                  .width(5.5)
                  .height(5.5)
                  .fill(this.colors.success)
                  .margin({ left: 2.5, right: 2.5 })
              }

              Text(this.getToolStepLabel(tool))
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)

              Text(this.getToolStepStatus(tool))
                .fontSize(11)
                .fontColor(this.colors.faint)
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)
          }, (tool: ToolItem, idx: number) => this.getToolItemKey(tool, idx))
        }
        .width('100%')
        .margin({ left: 7 })
        .padding({ left: 12, right: 4, top: 4, bottom: 6 })
        .border({ width: { left: 1 }, color: this.colors.railLine })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
  }

  @Builder
  MarkdownBlockByIndexBuilder(blockIdx: number) {
    if (this.isBlockUiCard(blockIdx)) {
      this.UiCardBlockBuilder(blockIdx)
    } else if (this.getBlockType(blockIdx) === 'image') {
      Column({ space: 6 }) {
        Stack({ alignContent: Alignment.Center }) {
          if (this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)).length > 0) {
            Image(this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)))
              .width('100%')
              .constraintSize({ minHeight: 120, maxHeight: 280 })
              .objectFit(ImageFit.Cover)
              .borderRadius(12)
              .onError(() => {
                this.handleSignedImageLoadError(this.getBlockMediaUrl(blockIdx));
              })
              .onClick(() => {
                triggerLightTap();
                this.onPreviewImage(
                  this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)),
                  this.getBlockMediaAlt(blockIdx).length > 0
                    ? this.getBlockMediaAlt(blockIdx)
                    : this.getBlockFilename(blockIdx)
                );
              })
          } else {
            Column({ space: 6 }) {
              LoadingProgress()
                .width(20)
                .height(20)
                .color(this.colors.accent)
              Text(this.getBlockFilename(blockIdx))
                .fontSize(12)
                .fontColor(this.colors.faint)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 200 })
            }
            .width('100%')
            .height(140)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .backgroundColor(this.colors.surface)
            .onClick(() => {
              this.openSignedMediaFile(
                this.getBlockMediaUrl(blockIdx),
                this.getBlockFilename(blockIdx),
                'image'
              );
            })
          }
        }
        .width('100%')
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
        .clip(true)

        if (this.getBlockMediaAlt(blockIdx).length > 0) {
          Text(this.getBlockMediaAlt(blockIdx))
            .fontSize(12)
            .fontColor(this.colors.faint)
            .width('100%')
        }
      }
      .width('100%')
    } else if (this.getBlockType(blockIdx) === 'file_card') {
      if (this.getBlockMediaKind(blockIdx) === 'video' || isVideoPathOrExt(this.getBlockFilename(blockIdx))) {
        this.VideoCoverCardBuilder(this.getBlockMediaUrl(blockIdx), this.getBlockFilename(blockIdx))
      } else if (this.getBlockMediaKind(blockIdx) === 'audio' || isAudioPathOrExt(this.getBlockFilename(blockIdx))) {
        this.AudioInlineCardBuilder(this.getBlockMediaUrl(blockIdx), this.getBlockFilename(blockIdx), 0)
      } else {
        Row({ space: 12 }) {
          Column() {
            Text(getFileTypeBadge(this.getBlockFilename(blockIdx), this.getBlockMediaKind(blockIdx)))
              .fontSize(10.5)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.accent)
          }
          .width(42)
          .height(42)
          .borderRadius(11)
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)
          .backgroundColor(this.colors.accentSoft)

          Column({ space: 2 }) {
            Text(this.getBlockFilename(blockIdx))
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(this.openingMediaUrl === this.getBlockMediaUrl(blockIdx).trim()
              ? '正在获取预览链接…'
              : '点击查看或下载文件')
              .fontSize(11.5)
              .fontColor(this.colors.faint)
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)

          if (this.openingMediaUrl === this.getBlockMediaUrl(blockIdx).trim()) {
            LoadingProgress()
              .width(16)
              .height(16)
              .color(this.colors.accent)
          } else {
            Image($r('app.media.ic_nav_external'))
              .width(16)
              .height(16)
              .fillColor(this.colors.muted)
          }
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .backgroundColor(this.colors.surface)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.openSignedMediaFile(
            this.getBlockMediaUrl(blockIdx),
            this.getBlockFilename(blockIdx),
            this.getBlockMediaKind(blockIdx)
          );
        })
      }
    } else if (this.getBlockType(blockIdx) === 'math') {
      Scroll() {
        Column() {
          Text(this.getBlockText(blockIdx))
            .fontSize(15)
            .fontStyle(FontStyle.Italic)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .lineHeight(24)
            .textAlign(TextAlign.Center)
            .copyOption(CopyOptions.LocalDevice)
        }
        .constraintSize({ minWidth: '100%' })
        .alignItems(HorizontalAlign.Center)
        .padding({ left: 16, right: 16, top: 12, bottom: 12 })
      }
      .width('100%')
      .scrollable(ScrollDirection.Horizontal)
      .scrollBar(BarState.Off)
      .backgroundColor(this.colors.code)
      .borderRadius(10)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getBlockType(blockIdx) === 'hr') {
      Divider()
        .strokeWidth(1)
        .color(this.colors.border)
        .margin({ top: 6, bottom: 6 })
        .width('100%')
    } else if (this.getBlockType(blockIdx) === 'table') {
      this.MarkdownTableBuilder(
        this.getBlockTableHeaders(blockIdx),
        this.getBlockTableRows(blockIdx),
        this.msgKey + '_tbl_' + blockIdx.toString()
      )
    } else if (this.getBlockType(blockIdx) === 'heading') {
      if (this.getBlockLevel(blockIdx) <= 1) {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 20, this.colors.fg, 27, true)
        }
        .width('100%')
        .margin({ top: 6, bottom: 2 })
      } else if (this.getBlockLevel(blockIdx) === 2) {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 18, this.colors.fg, 25, true)
        }
        .width('100%')
        .padding({ bottom: 6 })
        .margin({ top: 6, bottom: 2 })
        .border({ width: { bottom: 1 }, color: this.colors.border })
      } else {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 16, this.colors.fg, 23, true)
        }
        .width('100%')
        .margin({ top: 4, bottom: 2 })
      }
    } else if (this.getBlockType(blockIdx) === 'quote') {
      Column() {
        this.RichInlineTextBuilder(this.getBlockText(blockIdx), 14.5, this.colors.muted, 23, false)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .backgroundColor(this.colors.surface)
      .border({ width: { left: 2 }, color: this.colors.quoteBar })
      .borderRadius({ topLeft: 0, topRight: 8, bottomRight: 8, bottomLeft: 0 })
      .clip(true)
    } else if (this.getBlockType(blockIdx) === 'list') {
      Column({ space: 6 }) {
        ForEach(this.getBlockItems(blockIdx), (li: string, liIdx: number) => {
          Row({ space: 8 }) {
            Text(this.getBlockListMarker(blockIdx, liIdx))
              .fontSize(14.5)
              .fontColor(this.colors.faint)
              .lineHeight(25)
              .constraintSize({ minWidth: 16 })
            Column() {
              this.RichInlineTextBuilder(this.getBlockListItem(blockIdx, liIdx), 15, this.colors.fg, 25, false)
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
          .padding({ left: this.getBlockListLevel(blockIdx, liIdx) >= 1 ? 22 : 6 })
        }, (li: string, liIdx: number) => this.msgKey + '_li_' + blockIdx.toString() + '_' + liIdx.toString() + '_' + this.getBlockListLevel(blockIdx, liIdx).toString() + '_' + li)
      }
      .width('100%')
    } else if (this.getBlockType(blockIdx) === 'code') {
      Column({ space: 0 }) {
        // .oc-code-shell foggy top header bar (code/terminal glyph + lang + line count + wrap + copy + collapse)
        Row({ space: 6 }) {
          Text(isShellLanguage(this.getBlockLanguage(blockIdx)) ? '>_ ' : '</> ')
            .fontSize(11)
            .fontFamily('monospace')
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.faint)

          Text(this.getBlockLanguage(blockIdx))
            .fontSize(11.5)
            .fontFamily('monospace')
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })

          if (this.getBlockCodeLineCount(blockIdx) > 0) {
            Text(this.getBlockCodeLineCount(blockIdx).toString() + ' 行')
              .fontSize(10.5)
              .fontFamily('monospace')
              .fontColor(this.colors.faint)
          }

          Blank()

          if (this.canCollapseCodeBlock(blockIdx) && !this.isCodeBlockCollapsedNow(blockIdx)) {
            Text('收起')
              .fontSize(11)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.faint)
              .padding({ left: 7, right: 7, top: 3.5, bottom: 3.5 })
              .borderRadius(6)
              .onClick(() => {
                this.setCodeBlockExpanded(blockIdx, false);
              })
          }

          // Wrap toggle button
          Text('换行')
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.codeWrapEnabled ? this.colors.accent : this.colors.faint)
            .padding({ left: 7, right: 7, top: 3.5, bottom: 3.5 })
            .borderRadius(6)
            .backgroundColor(this.codeWrapEnabled ? this.colors.accentSoft : Color.Transparent)
            .border({
              width: this.codeWrapEnabled ? 0.5 : 0,
              color: this.codeWrapEnabled ? this.colors.accent : Color.Transparent
            })
            .onClick(() => {
              triggerLightTap();
              this.codeWrapEnabled = !this.codeWrapEnabled;
            })

          Row({ space: 4 }) {
            Image(this.copiedBlockKey === this.getCodeBlockKey(blockIdx)
              ? $r('app.media.ic_nav_check')
              : $r('app.media.ic_nav_copy'))
              .width(12)
              .height(12)
              .fillColor(this.copiedBlockKey === this.getCodeBlockKey(blockIdx)
                ? this.colors.success
                : this.colors.muted)
            Text(this.copiedBlockKey === this.getCodeBlockKey(blockIdx) ? '已复制' : '复制')
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.copiedBlockKey === this.getCodeBlockKey(blockIdx)
                ? this.colors.success
                : this.colors.muted)
          }
          .padding({ left: 7, right: 7, top: 3.5, bottom: 3.5 })
          .borderRadius(6)
          .backgroundColor(this.copiedBlockKey === this.getCodeBlockKey(blockIdx)
            ? this.colors.successSoft
            : Color.Transparent)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.copyTextToPasteboard(this.getCodeBlockKey(blockIdx), this.getBlockText(blockIdx));
          })
        }
        .width('100%')
        .height(36)
        .padding({ left: 12, right: 8 })
        .backgroundColor(this.colors.codeHeader)
        .border({ width: { bottom: 0.5 }, color: this.colors.border })
        .alignItems(VerticalAlign.Center)

        Stack({ alignContent: Alignment.Bottom }) {
          if (this.codeWrapEnabled) {
            Text(this.getDisplayCodeText(blockIdx))
              .width('100%')
              .fontSize(13)
              .fontFamily('monospace')
              .fontColor(this.colors.fg)
              .lineHeight(20)
              .padding({
                left: 12,
                right: 12,
                top: 12,
                bottom: this.isCodeBlockCollapsedNow(blockIdx) ? 46 : 12
              })
              .copyOption(CopyOptions.LocalDevice)
          } else {
            Scroll() {
              Text(this.getDisplayCodeText(blockIdx))
                .fontSize(13)
                .fontFamily('monospace')
                .fontColor(this.colors.fg)
                .lineHeight(20)
                .padding({
                  left: 12,
                  right: 12,
                  top: 12,
                  bottom: this.isCodeBlockCollapsedNow(blockIdx) ? 46 : 12
                })
                .copyOption(CopyOptions.LocalDevice)
            }
            .width('100%')
            .scrollable(ScrollDirection.Horizontal)
            .scrollBar(BarState.Off)
          }

          if (this.isCodeBlockCollapsedNow(blockIdx)) {
            Column() {
              Row({ space: 5 }) {
                Image($r('app.media.ic_nav_chevron_down'))
                  .width(12)
                  .height(12)
                  .fillColor(this.colors.fg)
                Text('展开全部 ' + this.getBlockCodeLineCount(blockIdx).toString() + ' 行')
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
              }
              .height(32)
              .padding({ left: 14, right: 14 })
              .borderRadius(999)
              .backgroundColor(this.colors.surface)
              .border({ width: 1, color: this.colors.borderStrong })
              .shadow({
                radius: this.colors.dark ? 0 : 8,
                color: this.colors.shadowSoft,
                offsetX: 0,
                offsetY: this.colors.dark ? 0 : 1
              })
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.setCodeBlockExpanded(blockIdx, true);
              })
            }
            .width('100%')
            .height(68)
            .justifyContent(FlexAlign.End)
            .alignItems(HorizontalAlign.Center)
            .padding({ bottom: 10 })
            .linearGradient({
              angle: 180,
              colors: this.getCodeFadeGradientColors()
            })
          }
        }
        .width('100%')
        .backgroundColor(this.colors.code)
      }
      .width('100%')
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    } else {
      this.RichInlineTextBuilder(this.getBlockText(blockIdx), 15, this.colors.fg, 25, false)
    }
  }

  @Builder
  OptionGroupCardBuilder(group: OptionGroup, groupIdx: number) {
    Column({ space: 10 }) {
      Row({ space: 6 }) {
        Text(group.question.length > 0 ? group.question : '请选择一项')
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .layoutWeight(1)
        if (group.multi) {
          Text('多选')
            .fontSize(11)
            .fontColor(this.colors.accent)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.accentSoft)
            .borderRadius(4)
        }
        if (this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
          Text('已提交')
            .fontSize(11)
            .fontColor(this.colors.success)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.successSoft)
            .borderRadius(4)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column({ space: 8 }) {
        ForEach(group.options, (opt: OptionItem, optIdx: number) => {
          Row({ space: 10 }) {
            this.ChoiceIndicatorBuilder(
              this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label),
              group.multi
            )

            Column({ space: 2 }) {
              Text(opt.label)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
              if (opt.desc.length > 0) {
                Text(opt.desc)
                  .fontSize(12)
                  .fontColor(this.colors.faint)
                  .lineHeight(17)
              }
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .constraintSize({ minHeight: 44 })
          .padding({ left: 12, right: 12, top: 9, bottom: 9 })
          .borderRadius(9)
          .backgroundColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
            ? this.colors.accentSoft
            : this.colors.bg)
          .border({
            width: 1,
            color: this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? this.colors.accent
              : this.colors.border
          })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.toggleOptionChoice(this.getOptionGroupKey(groupIdx), group.multi, opt.label);
          })
        }, (opt: OptionItem, optIdx: number) => this.msgKey + '_o_' + groupIdx.toString() + '_' + optIdx.toString() + '_' + opt.label)
      }
      .width('100%')

      if (!this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
        Row() {
          Blank()
          Text('提交选择')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primaryFg
              : this.colors.faint)
            .padding({ left: 16, right: 16, top: 8, bottom: 8 })
            .borderRadius(8)
            .backgroundColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primary
              : this.colors.skeleton)
            .onClick(() => {
              this.submitOptionGroup(this.getOptionGroupKey(groupIdx), group);
            })
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  PermissionCardBuilder(perm: PermissionRequestItem) {
    Column({ space: 10 }) {
      Row({ space: 9 }) {
        // Lightweight .oc-icon-badge-warning (zero thick 3vp left bar!)
        Stack({ alignContent: Alignment.Center }) {
          Image($r('app.media.ic_nav_bell'))
            .width(15)
            .height(15)
            .fillColor(this.colors.warning)
        }
        .width(28)
        .height(28)
        .borderRadius(8)
        .backgroundColor(this.colors.warningSoft)

        Text(perm.isAskUserQuestion ? '需要你的回答' : '需要你的确认')
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        if (perm.toolName.length > 0) {
          Text(humanizeToolName(perm.toolName))
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.warning)
            .padding({ left: 7, right: 7, top: 2, bottom: 2 })
            .borderRadius(6)
            .backgroundColor(this.colors.warningSoft)
        }
        Blank()
        if (perm.settled) {
          Text(perm.behavior === 'allow' ? '已批准' : '已拒绝')
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(perm.behavior === 'allow' ? this.colors.success : this.colors.muted)
            .padding({ left: 7, right: 7, top: 2, bottom: 2 })
            .borderRadius(6)
            .backgroundColor(perm.behavior === 'allow' ? this.colors.successSoft : this.colors.hover)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

        if (perm.isAskUserQuestion && perm.questions.length > 0) {
          Column({ space: 10 }) {
            ForEach(perm.questions, (q: OptionGroup, qIdx: number) => {
              Column({ space: 6 }) {
                Text(q.question)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
                  .width('100%')

                ForEach(q.options, (opt: OptionItem, optIdx: number) => {
                  Row({ space: 10 }) {
                    this.ChoiceIndicatorBuilder(
                      this.isPermAnswerSelected(perm.requestId, q.question, opt.label),
                      q.multi
                    )
                    Column({ space: 2 }) {
                      Text(opt.label)
                        .fontSize(13.5)
                        .fontColor(this.colors.fg)
                      if (opt.desc.length > 0) {
                        Text(opt.desc)
                          .fontSize(11.5)
                          .fontColor(this.colors.faint)
                      }
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                  }
                  .width('100%')
                  .constraintSize({ minHeight: 40 })
                  .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                  .borderRadius(9)
                  .backgroundColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                    ? this.colors.accentSoft
                    : this.colors.bg)
                  .border({
                    width: 1,
                    color: this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? this.colors.accent
                      : this.colors.border
                  })
                  .alignItems(VerticalAlign.Center)
                  .onClick(() => {
                    if (!perm.settled) {
                      this.togglePermAnswer(perm.requestId, q.question, q.multi, opt.label);
                    }
                  })
                }, (opt: OptionItem, optIdx: number) => perm.requestId + '_qo_' + qIdx.toString() + '_' + optIdx.toString())

                // Custom "Other" input option for AskUserQuestion
                Row({ space: 10 }) {
                  this.ChoiceIndicatorBuilder(
                    this.isPermOtherOpen(perm.requestId, q.question),
                    q.multi
                  )
                  Text('其他（自定义输入）')
                    .fontSize(13.5)
                    .fontColor(this.colors.fg)
                    .layoutWeight(1)
                }
                .width('100%')
                .constraintSize({ minHeight: 40 })
                .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                .borderRadius(9)
                .backgroundColor(this.isPermOtherOpen(perm.requestId, q.question)
                  ? this.colors.accentSoft
                  : this.colors.bg)
                .border({
                  width: 1,
                  color: this.isPermOtherOpen(perm.requestId, q.question)
                    ? this.colors.accent
                    : this.colors.border
                })
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  if (!perm.settled) {
                    this.togglePermOther(perm.requestId, q.question, q.multi);
                  }
                })

                if (this.isPermOtherOpen(perm.requestId, q.question) && !perm.settled) {
                  TextInput({
                    text: this.getPermCustomText(perm.requestId, q.question),
                    placeholder: '请输入自定义回答…'
                  })
                    .width('100%')
                    .height(42)
                    .fontSize(13.5)
                    .fontColor(this.colors.fg)
                    .placeholderColor(this.colors.faint)
                    .caretColor(this.colors.accent)
                    .backgroundColor(this.colors.bg)
                    .borderRadius(9)
                    .border({ width: 1, color: this.colors.borderStrong })
                    .padding({ left: 12, right: 12 })
                    .onChange((val: string) => {
                      this.setPermCustomText(perm.requestId, q.question, val);
                    })
                }
              }
              .width('100%')
            }, (q: OptionGroup, qIdx: number) => perm.requestId + '_q_' + qIdx.toString())
          }
          .width('100%')
        } else {
          // Natural human Chinese summary only — never dump raw JSON parameters
          Text(humanizePermissionSummary(perm.toolName, perm.inputPreview, perm.computerReason, perm.approvalInvalid))
            .fontSize(13.5)
            .fontColor(this.colors.muted)
            .lineHeight(20)
            .width('100%')
        }

        if (!perm.settled) {
          Row({ space: 10 }) {
            Text(perm.isAskUserQuestion ? '跳过' : '拒绝')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .backgroundColor(this.colors.surface)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                triggerConfirmTap();
                this.onRespondPermission(perm.requestId, false, '用户拒绝', new Map<string, string>());
              })

            if (!perm.approvalInvalid) {
              Text(perm.isAskUserQuestion ? '提交回答' : '批准执行')
                .layoutWeight(1)
                .height(40)
                .textAlign(TextAlign.Center)
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.primaryFg)
                .backgroundColor(this.colors.primary)
                .borderRadius(10)
                .onClick(() => {
                  triggerConfirmTap();
                  if (perm.isAskUserQuestion) {
                    this.onRespondPermission(perm.requestId, true, '', this.buildPermAnswerMap(perm));
                  } else {
                    this.onRespondPermission(perm.requestId, true, '', new Map<string, string>());
                  }
                })
            }
          }
          .width('100%')
          .margin({ top: 2 })
        }
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
    .shadow({
      radius: this.colors.dark ? 0 : 8,
      color: this.colors.shadowSoft,
      offsetX: 0,
      offsetY: this.colors.dark ? 0 : 1
    })
  }

  @Builder
  AssistantContentBuilder() {
    Column({ space: 10 }) {
      if (this.itemMsg.thinkingText.trim().length > 0) {
        this.ThinkingDisclosureBuilder()
      }

      if (this.itemMsg.tools.length > 0) {
        this.ToolsSummaryCapsuleBuilder()
      }

      if (this.itemMsg.media.length > 0) {
        this.MediaAttachmentsBuilder(false)
      }

      if (this.parsed.blocks.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.parsed.blocks, (block: MarkdownBlock, blockIdx: number) => {
            this.MarkdownBlockByIndexBuilder(blockIdx)
          }, (block: MarkdownBlock, blockIdx: number) => this.msgKey + '_b_' + blockIdx.toString() + '_' + block.type + '_' + block.uiType + '_' + block.mediaUrl)
        }
        .width('100%')
      } else if (this.itemMsg.streaming && this.itemMsg.thinkingText.trim().length === 0 && this.itemMsg.tools.length === 0) {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
          Text('正在组织回复…')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .padding({ top: 4, bottom: 4 })
      }

      if (this.itemMsg.errorCode.length > 0 || this.itemMsg.errorMessage.length > 0) {
        if (this.isCompactInProgressError()) {
          Row({ space: 8 }) {
            Text(this.getFriendlyErrorBody())
              .fontSize(12.5)
              .fontColor(this.colors.warning)
              .lineHeight(18)
              .layoutWeight(1)
          }
          .width('100%')
          .padding({ left: 12, right: 12, top: 9, bottom: 9 })
          .backgroundColor(this.colors.statusBannerWarnBg)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.statusBannerWarnBorder })
          .alignItems(VerticalAlign.Center)
        } else if (this.isServiceRestartError()) {
          Column({ space: 8 }) {
            Column({ space: 4 }) {
              Text('服务刚刚完成更新')
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.warning)
              Text(this.getFriendlyErrorBody().length > 0
                ? this.getFriendlyErrorBody()
                : '回复已暂停在断点，点击下方按钮可从断点继续。')
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .lineHeight(18)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)

            if (!this.chatStreaming) {
              Row() {
                Text('从断点继续')
                  .fontSize(12.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.warning)
                  .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                  .backgroundColor(this.colors.surface)
                  .borderRadius(8)
                  .border({ width: 1, color: this.colors.warning })
                  .onClick(() => {
                    triggerConfirmTap();
                    this.onSendMessage('继续', []);
                  })
              }
              .width('100%')
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(12)
          .backgroundColor(this.colors.warningSoft)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.warning })
        } else {
          Column({ space: 8 }) {
            Column({ space: 4 }) {
              Text('本次回复未能完成')
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.danger)
              if (this.getFriendlyErrorBody().length > 0) {
                Text(this.getFriendlyErrorBody())
                  .fontSize(12.5)
                  .fontColor(this.colors.danger)
                  .lineHeight(18)
              }
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)

            if (!this.chatStreaming && !isCallbackRow(this.itemMsg)) {
              Row() {
                Text('重试')
                  .fontSize(12.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.danger)
                  .padding({ left: 12, right: 12, top: 5, bottom: 5 })
                  .backgroundColor(this.colors.surface)
                  .borderRadius(8)
                  .border({ width: 1, color: this.colors.danger })
                  .onClick(() => {
                    triggerConfirmTap();
                    this.onRegenerateMessage(this.itemMsg);
                  })
              }
              .width('100%')
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(12)
          .backgroundColor(this.colors.dangerSoft)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.danger })
        }
      }

      if (this.effectiveOptionGroups.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.effectiveOptionGroups, (group: OptionGroup, gIdx: number) => {
            this.OptionGroupCardBuilder(group, gIdx)
          }, (group: OptionGroup, gIdx: number) => this.getOptionGroupKey(gIdx) + '_' + this.itemMsg.revision.toString())
        }
        .width('100%')
      }

      if (this.itemMsg.permission !== null) {
        this.PermissionCardBuilder(this.itemMsg.permission)
      }

      if (!this.itemMsg.streaming && (this.itemMsg.text.trim().length > 0 || (this.isLastAssistantMessage() && !this.chatStreaming))) {
        Row({ space: 8 }) {
          if (this.itemMsg.text.trim().length > 0) {
            Row({ space: 4 }) {
              Image(this.copiedBlockKey === this.msgKey + '_full'
                ? $r('app.media.ic_nav_check')
                : $r('app.media.ic_nav_copy'))
                .width(13)
                .height(13)
                .fillColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.success : this.colors.faint)
              Text(this.copiedBlockKey === this.msgKey + '_full' ? '已复制' : '复制全文')
                .fontSize(12)
                .fontColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.success : this.colors.faint)
            }
            .padding({ left: 9, right: 9, top: 5, bottom: 5 })
            .borderRadius(7)
            .backgroundColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.successSoft : this.colors.surface)
            .border({ width: 0.5, color: this.colors.border })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.copyTextToPasteboard(this.msgKey + '_full', this.getCleanCopyText());
            })
          }

          if (this.isLastAssistantMessage() && !this.chatStreaming && !this.isCompactInProgressError() && !isCallbackRow(this.itemMsg)) {
            Row({ space: 4 }) {
              Image($r('app.media.ic_nav_refresh'))
                .width(13)
                .height(13)
                .fillColor(this.colors.muted)
              Text('重新生成')
                .fontSize(12)
                .fontColor(this.colors.muted)
            }
            .padding({ left: 9, right: 9, top: 5, bottom: 5 })
            .borderRadius(7)
            .backgroundColor(this.colors.surface)
            .border({ width: 0.5, color: this.colors.border })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              triggerConfirmTap();
              this.onRegenerateMessage(this.itemMsg);
            })
          }
        }
        .width('100%')
        .padding({ top: 2 })
        .alignItems(VerticalAlign.Center)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16 })
    .gesture(
      LongPressGesture({ repeat: false, duration: 450 })
        .onAction(() => {
          if (!this.itemMsg.streaming) {
            triggerConfirmTap();
            this.onOpenMessageMenu(this.itemMsg, this.getCleanCopyText());
          }
        })
    )
  }

  build() {
    Column() {
      if (this.itemMsg.role === 'user' && isCallbackRow(this.itemMsg)) {
        Text('后台任务跟进').fontSize(12).fontColor(this.colors.muted)
      } else if (this.itemMsg.role === 'user') {
        this.UserMessageBuilder()
      } else if (this.itemMsg.role === 'system') {
        Row() {
          Text(this.itemMsg.text)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .padding({ left: 12, right: 12, top: 5, bottom: 5 })
            .backgroundColor(this.colors.surface)
            .borderRadius(999)
            .border({ width: 0.5, color: this.colors.border })
        }
        .width('100%')
        .justifyContent(FlexAlign.Center)
        .padding({ left: 16, right: 16 })
      } else if (this.itemMsg.role === 'permission' && this.itemMsg.permission !== null) {
        Column() {
          this.PermissionCardBuilder(this.itemMsg.permission)
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      } else {
        this.AssistantContentBuilder()
      }
    }
    .width('100%')
  }
}

