import { common } from '@kit.AbilityKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import photoAccessHelper from '@ohos.file.photoAccessHelper';
import {
  ChatMessage,
  isCallbackRow,
  MediaAttachment,
  ModelInfo,
  modelSupportsDeepThinking
} from '../model/Models';
import { ParsedAssistant } from '../model/MarkdownParser';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { humanizeStageStatus } from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';
import {
  createQuickPrompts,
  extractFilenameFromUri,
  guessMimeTypeFromName,
  QuickPromptCard,
  readUriToArrayBufferAsync,
  UriReadResult
} from './ChatUiCardParser';
import {
  ChatMessageItem,
  getCachedParsedAssistant
} from './ChatMessageItem';
import { ChatComposerBar } from './ChatComposerBar';

export { clearAssistantParseCache } from './ChatMessageItem';


function stableKeyOfMessage(m: ChatMessage): string {
  return m.localKey.length > 0 ? m.localKey : m.id;
}

class ChatMessageDataSource implements IDataSource {
  private items: ChatMessage[] = [];
  private listeners: DataChangeListener[] = [];

  totalCount(): number {
    return this.items.length;
  }

  getData(index: number): ChatMessage {
    return this.items[index];
  }

  registerDataChangeListener(listener: DataChangeListener): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] === listener) {
        return;
      }
    }
    this.listeners.push(listener);
  }

  unregisterDataChangeListener(listener: DataChangeListener): void {
    const next: DataChangeListener[] = [];
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] !== listener) {
        next.push(this.listeners[i]);
      }
    }
    this.listeners = next;
  }

  private notifyReload(): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataReloaded();
    }
  }

  private notifyAdd(index: number): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataAdd(index);
    }
  }

  sync(nextList: ChatMessage[], changedKey: string, switchedSession: boolean): void {
    if (nextList.length === 0) {
      if (this.items.length > 0) {
        this.items = [];
        this.notifyReload();
      }
      return;
    }

    // Fast path 1: in-place streaming update of an existing message (ChatMessageItem updates via clarvy_msg_signal)
    if (!switchedSession && this.items.length === nextList.length && changedKey.length > 0 && changedKey !== '*') {
      let keysMatch: boolean = true;
      for (let i: number = 0; i < nextList.length; i++) {
        if (stableKeyOfMessage(this.items[i]) !== stableKeyOfMessage(nextList[i])) {
          keysMatch = false;
          break;
        }
      }
      if (keysMatch) {
        this.items = nextList.slice();
        return;
      }
    }

    // Fast path 2: appended 1 new item at tail
    if (!switchedSession && nextList.length === this.items.length + 1) {
      let prefixMatch: boolean = true;
      for (let i: number = 0; i < this.items.length; i++) {
        if (stableKeyOfMessage(this.items[i]) !== stableKeyOfMessage(nextList[i])) {
          prefixMatch = false;
          break;
        }
      }
      if (prefixMatch) {
        this.items = nextList.slice();
        this.notifyAdd(this.items.length - 1);
        return;
      }
    }

    this.items = nextList.slice();
    this.notifyReload();
  }
}

@Component
export struct ChatView {
  api: ClarvyApiClient = getSharedApiClient();
  @Prop @Watch('onColorsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop @Watch('onActiveSessionChanged') activeSessionId: string = '';
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop viewportWidthVp: number = 390;
  @Link messages: ChatMessage[];
  @Prop @Watch('onMessageTickUpdated') messageTick: number = 0;
  @Prop changedMsgId: string = '';
  @Prop @Watch('onStreamingChanged') streaming: boolean = false;
  @Prop turnStatus: string = '';
  @Prop turnDetail: string = '';
  @Link models: ModelInfo[];
  @Prop selectedModelId: string = '';
  @Prop selectedEffort: string = '';
  @Prop @Watch('onExternalModelPickerTrigger') modelPickerTick: number = 0;

  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onStopGeneration: () => void = () => {};
  onSelectModel: (modelId: string, effort: string) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenExploreRoute: (path: string, title: string) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Provide('clarvy_chat_colors') providedColors: ThemeColors = resolveThemeColors('light', false);
  @Provide('clarvy_msg_signal') msgSignal: string = '';
  @Provide('clarvy_last_assistant_key') lastAssistantKey: string = '';
  @Provide('clarvy_chat_streaming') chatStreaming: boolean = false;
  @Provide('clarvy_active_session_id') providedSessionId: string = '';
  @Provide('clarvy_audio_url') playingAudioUrl: string = '';
  @Provide('clarvy_audio_paused') playingAudioPaused: boolean = false;
  @Provide('clarvy_audio_cur_sec') playingAudioCurSec: number = 0;
  @Provide('clarvy_audio_dur_sec') playingAudioDurSec: number = 0;

  @State draftFillText: string = '';
  @State draftFillTick: number = 0;
  @State pendingMedia: MediaAttachment[] = [];
  @State nextSuggestions: string[] = [];
  @State isAtBottom: boolean = true;

  @State activeSheet: string = ''; // '' | 'model' | 'attach' | 'msg_menu'
  @State sheetVisible: boolean = false;
  @State attachUploading: boolean = false;
  @State menuTargetMsg: ChatMessage | null = null;
  @State menuCleanText: string = '';

  @State previewImageUrl: string = '';
  @State previewImageTitle: string = '';
  @State previewScale: number = 1.0;
  @State previewOffsetX: number = 0;
  @State previewOffsetY: number = 0;
  @State savingPreviewImage: boolean = false;

  @State videoPreviewUrl: string = '';
  @State videoPreviewTitle: string = '';

  private listScroller: Scroller = new Scroller();
  private messageDataSource: ChatMessageDataSource = new ChatMessageDataSource();
  private quickPrompts: QuickPromptCard[] = createQuickPrompts();
  private scrollTimer: number = -1;
  private userScrolledUp: boolean = false;
  private prevFirstMsgKey: string = '';
  private messageMap: Map<string, ChatMessage> = new Map<string, ChatMessage>();
  private previewPinchBase: number = 1.0;
  private previewPanStartX: number = 0;
  private previewPanStartY: number = 0;
  private videoController: VideoController = new VideoController();
  private audioController: VideoController = new VideoController();
  private lastKbDismissAt: number = 0;

  aboutToAppear(): void {
    this.providedColors = this.colors;
    this.chatStreaming = this.streaming;
    this.providedSessionId = this.activeSessionId;
    this.rebuildMessageIndex();
    this.messageDataSource.sync(this.messages, '*', true);
    this.refreshNextSuggestions();
  }

  aboutToDisappear(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = -1;
    }
    this.stopAudioPlayback();
    this.closeVideoPreview();
  }

  onColorsChanged(): void {
    this.providedColors = this.colors;
  }

  onActiveSessionChanged(): void {
    this.providedSessionId = this.activeSessionId;
    this.stopAudioPlayback();
    this.closeVideoPreview();
  }

  private openVideoPreview(signedUrl: string, title: string): void {
    this.stopAudioPlayback();
    this.videoPreviewUrl = signedUrl;
    this.videoPreviewTitle = title.trim().length > 0 ? title.trim() : '视频预览';
  }

  private closeVideoPreview(): void {
    if (this.videoPreviewUrl.length > 0) {
      try {
        this.videoController.stop();
      } catch (_stopErr) {
        // Ignore video stop error
      }
      this.videoPreviewUrl = '';
      this.videoPreviewTitle = '';
    }
  }

  private stopAudioPlayback(): void {
    if (this.playingAudioUrl.length > 0) {
      try {
        this.audioController.stop();
      } catch (_stopErr) {
        // Ignore audio stop error
      }
    }
    this.playingAudioUrl = '';
    this.playingAudioPaused = false;
    this.playingAudioCurSec = 0;
    this.playingAudioDurSec = 0;
  }

  private toggleAudioPlayback(signedUrl: string, _title: string): void {
    const trimmed: string = signedUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (this.playingAudioUrl === trimmed) {
      if (this.playingAudioPaused) {
        this.playingAudioPaused = false;
        try {
          this.audioController.start();
        } catch (_startErr) {
          // Ignore start error
        }
      } else {
        this.playingAudioPaused = true;
        try {
          this.audioController.pause();
        } catch (_pauseErr) {
          // Ignore pause error
        }
      }
      return;
    }
    this.stopAudioPlayback();
    this.playingAudioUrl = trimmed;
    this.playingAudioPaused = false;
    this.playingAudioCurSec = 0;
    this.playingAudioDurSec = 0;
  }

  private dismissKeyboardSafely(): void {
    const now: number = Date.now();
    if (now - this.lastKbDismissAt < 350) {
      return;
    }
    this.lastKbDismissAt = now;
    try {
      this.getUIContext().getFocusController().clearFocus();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        // Ignore keyboard dismiss errors
      }
    }
  }

  onStreamingChanged(): void {
    this.chatStreaming = this.streaming;
    this.refreshNextSuggestions();
  }

  private getStableMsgKey(m: ChatMessage): string {
    return m.localKey.length > 0 ? m.localKey : m.id;
  }

  private rebuildMessageIndex(): void {
    this.messageMap.clear();
    let lastAsstKey: string = '';
    for (let i: number = 0; i < this.messages.length; i++) {
      const m: ChatMessage = this.messages[i];
      const stableKey: string = this.getStableMsgKey(m);
      this.messageMap.set(stableKey, m);
      if (m.id.length > 0 && m.id !== stableKey) {
        this.messageMap.set(m.id, m);
      }
      if (m.role === 'assistant') {
        lastAsstKey = stableKey;
      }
    }
    this.lastAssistantKey = lastAsstKey;
    if (this.messages.length > 0) {
      this.prevFirstMsgKey = this.getStableMsgKey(this.messages[0]);
    } else {
      this.prevFirstMsgKey = '';
    }
  }

  onMessageTickUpdated(): void {
    const count: number = this.messages.length;
    if (count === 0) {
      this.messageMap.clear();
      this.prevFirstMsgKey = '';
      this.lastAssistantKey = '';
      this.nextSuggestions = [];
      this.isAtBottom = true;
      this.messageDataSource.sync([], '*', true);
      return;
    }

    const firstKey: string = this.getStableMsgKey(this.messages[0]);
    const switchedSession: boolean = this.prevFirstMsgKey.length > 0 && firstKey !== this.prevFirstMsgKey;

    this.rebuildMessageIndex();
    this.chatStreaming = this.streaming;

    let targetKey: string = '*';
    if (this.changedMsgId.length > 0 && !switchedSession) {
      const targetMsg: ChatMessage | null = this.findMessageByKey(this.changedMsgId);
      if (targetMsg !== null) {
        targetKey = this.getStableMsgKey(targetMsg);
      }
    }
    this.messageDataSource.sync(this.messages, targetKey, switchedSession);
    this.msgSignal = targetKey + '|' + this.messageTick.toString();

    if (switchedSession) {
      this.userScrolledUp = false;
      this.isAtBottom = true;
    }

    this.refreshNextSuggestions();
    if (this.isAtBottom && !this.userScrolledUp) {
      this.scheduleScrollToBottom();
    }
  }

  private cancelPendingAutoScroll(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = -1;
    }
  }

  private scheduleScrollToBottom(): void {
    this.cancelPendingAutoScroll();
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = -1;
      if (this.isAtBottom && !this.userScrolledUp && this.messages.length > 0) {
        this.listScroller.scrollEdge(Edge.Bottom);
      }
    }, 45);
  }

  private handleListScrollIndex(_start: number, end: number): void {
    if (this.messages.length === 0) {
      this.userScrolledUp = false;
      this.isAtBottom = true;
      return;
    }
    if (end < this.messages.length - 1) {
      this.isAtBottom = false;
    } else if (!this.userScrolledUp) {
      this.isAtBottom = true;
    }
  }

  private handleListWillScroll(scrollOffset: number, scrollState: ScrollState): void {
    if (scrollState === ScrollState.Scroll && Math.abs(scrollOffset) > 3) {
      this.dismissKeyboardSafely();
    }
    if ((scrollState === ScrollState.Scroll || scrollState === ScrollState.Fling) && scrollOffset < -2) {
      this.userScrolledUp = true;
      if (this.isAtBottom) {
        this.isAtBottom = false;
      }
      this.cancelPendingAutoScroll();
    }
  }

  private scrollToBottomNow(): void {
    triggerLightTap();
    this.userScrolledUp = false;
    this.isAtBottom = true;
    this.listScroller.scrollEdge(Edge.Bottom);
  }

  private findMessageByKey(key: string): ChatMessage | null {
    const mapped: ChatMessage | undefined = this.messageMap.get(key);
    if (mapped !== undefined) {
      return mapped;
    }
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const m: ChatMessage = this.messages[i];
      if (m.id === key || m.localKey === key) {
        return m;
      }
    }
    return null;
  }

  private refreshNextSuggestions(): void {
    if (this.streaming || this.messages.length === 0) {
      if (this.nextSuggestions.length > 0) {
        this.nextSuggestions = [];
      }
      return;
    }
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const m: ChatMessage = this.messages[i];
      if (m.role !== 'assistant') {
        continue;
      }
      let raw: string = m.nextSuggestion.trim();
      if (raw.length === 0 && m.text.length > 0) {
        const parsed: ParsedAssistant = getCachedParsedAssistant(m);
        raw = parsed.nextSuggestion.trim();
      }
      if (raw.length === 0) {
        if (this.nextSuggestions.length > 0) {
          this.nextSuggestions = [];
        }
        return;
      }
      const lines: string[] = raw.split('\n');
      const chips: string[] = [];
      for (let j: number = 0; j < lines.length; j++) {
        const clean: string = lines[j].trim();
        if (clean.length > 0 && chips.length < 4) {
          chips.push(clean);
        }
      }
      this.nextSuggestions = chips;
      return;
    }
    if (this.nextSuggestions.length > 0) {
      this.nextSuggestions = [];
    }
  }

  onExternalModelPickerTrigger(): void {
    if (this.modelPickerTick > 0) {
      this.openModelPicker();
    }
  }

  private openModelPicker(): void {
    triggerLightTap();
    this.activeSheet = 'model';
    this.sheetVisible = true;
  }

  private openAttachSheet(): void {
    triggerLightTap();
    this.activeSheet = 'attach';
    this.sheetVisible = true;
  }

  private openMessageMenu(msg: ChatMessage, cleanText: string): void {
    this.menuTargetMsg = msg;
    this.menuCleanText = cleanText;
    this.activeSheet = 'msg_menu';
    this.sheetVisible = true;
  }

  private closeActiveSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
    this.menuTargetMsg = null;
    this.menuCleanText = '';
  }

  private copyMenuCleanText(): void {
    const textToCopy: string = this.menuCleanText.trim();
    if (textToCopy.length === 0) {
      promptAction.showToast({ message: '没有可复制的文本内容', duration: 1500 });
      this.closeActiveSheet();
      return;
    }
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, textToCopy);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      promptAction.showToast({ message: '已复制干净正文', duration: 1500 });
    } catch (_err) {
      promptAction.showToast({ message: '复制失败', duration: 1500 });
    }
    this.closeActiveSheet();
  }

  private resendMenuMessage(): void {
    const target: ChatMessage | null = this.menuTargetMsg;
    this.closeActiveSheet();
    if (target === null || this.streaming) {
      return;
    }
    triggerConfirmTap();
    if (target.role === 'user') {
      if (target.status === 'error') {
        this.onRetryUserMessage(target);
      } else {
        const mediaCopy: MediaAttachment[] = [];
        for (let i: number = 0; i < target.media.length; i++) {
          mediaCopy.push(target.media[i].clone());
        }
        this.isAtBottom = true;
        this.onSendMessage(target.text, mediaCopy);
      }
    } else {
      this.onRegenerateMessage(target);
    }
  }

  private openImagePreview(signedUrl: string, title: string): void {
    this.previewScale = 1.0;
    this.previewPinchBase = 1.0;
    this.previewOffsetX = 0;
    this.previewOffsetY = 0;
    this.previewPanStartX = 0;
    this.previewPanStartY = 0;
    this.previewImageUrl = signedUrl;
    this.previewImageTitle = title;
  }

  private closeImagePreview(): void {
    this.previewImageUrl = '';
    this.previewImageTitle = '';
    this.previewScale = 1.0;
    this.previewPinchBase = 1.0;
    this.previewOffsetX = 0;
    this.previewOffsetY = 0;
  }

  private togglePreviewDoubleTapZoom(): void {
    triggerLightTap();
    const anim: AnimateParam = { duration: 200, curve: Curve.FastOutSlowIn };
    if (this.previewScale > 1.1) {
      animateTo(anim, () => {
        this.previewScale = 1.0;
        this.previewOffsetX = 0;
        this.previewOffsetY = 0;
      });
      this.previewPinchBase = 1.0;
    } else {
      animateTo(anim, () => {
        this.previewScale = 2.2;
        this.previewOffsetX = 0;
        this.previewOffsetY = 0;
      });
      this.previewPinchBase = 2.2;
    }
  }

  private buildSheetOptions(): SheetOptions {
    if (this.activeSheet === 'attach' || this.activeSheet === 'msg_menu') {
      const compactOpts: SheetOptions = {
        detents: [230],
        dragBar: true,
        backgroundColor: this.colors.elevated,
        preferType: SheetType.BOTTOM,
        onDisappear: () => {
          this.sheetVisible = false;
          this.activeSheet = '';
          this.menuTargetMsg = null;
          this.menuCleanText = '';
        }
      };
      return compactOpts;
    }
    const opts: SheetOptions = {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.sheetVisible = false;
        this.activeSheet = '';
      }
    };
    return opts;
  }

  private getReadingColumnMaxWidth(): Length {
    return this.viewportWidthVp >= 600 ? 768 : '100%';
  }

  private getSelectedModelInfo(): ModelInfo | null {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.selectedModelId) {
        return this.models[i];
      }
    }
    if (this.models.length > 0 && this.selectedModelId.length === 0) {
      return this.models[0];
    }
    return null;
  }

  private isSelectedModelSupportingDeepThinking(): boolean {
    return modelSupportsDeepThinking(this.getSelectedModelInfo());
  }

  private isDeepThinkingEnabled(): boolean {
    if (!this.isSelectedModelSupportingDeepThinking()) {
      return false;
    }
    return this.selectedEffort === 'high' || this.selectedEffort === 'xhigh' || this.selectedEffort === 'max';
  }

  private toggleDeepThinking(): void {
    if (!this.isSelectedModelSupportingDeepThinking()) {
      return;
    }
    triggerLightTap();
    const nextEffort: string = this.isDeepThinkingEnabled() ? '' : 'high';
    this.onSelectModel(this.selectedModelId, nextEffort);
  }

  private getPreviewZoomLabel(): string {
    const pct: number = Math.round(this.previewScale * 100);
    return pct.toString() + '%';
  }

  private copyPreviewImageLink(): void {
    if (this.previewImageUrl.length === 0) {
      return;
    }
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, this.previewImageUrl);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      promptAction.showToast({ message: '已复制临时链接，链接稍后会失效', duration: 2000 });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '复制链接失败', duration: 1600 });
      }
    }
  }

  private deriveExportImageName(): string {
    const raw: string = this.previewImageTitle.trim();
    if (raw.length > 0 && raw.indexOf('.') > 0) {
      return raw;
    }
    return 'clarvy_image_' + Date.now().toString() + '.png';
  }

  private async savePreviewImageWithPicker(): Promise<void> {
    if (this.savingPreviewImage || this.previewImageUrl.length === 0) {
      return;
    }
    triggerLightTap();
    this.savingPreviewImage = true;
    let outFile: fileIo.File | null = null;
    try {
      const dlRes: ApiResult<ArrayBuffer> = await this.api.fetchBinary(this.previewImageUrl, 30000);
      if (!dlRes.ok || dlRes.data === null || dlRes.data.byteLength === 0) {
        promptAction.showToast({ message: '下载图片失败，请稍后重试', duration: 2000 });
        return;
      }
      const saveOpts: picker.DocumentSaveOptions = new picker.DocumentSaveOptions();
      saveOpts.newFileNames = [this.deriveExportImageName()];
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(ctx);
      const uris: string[] = await docPicker.save(saveOpts);
      if (uris.length === 0 || uris[0].length === 0) {
        return;
      }
      outFile = await fileIo.open(uris[0], fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      await fileIo.write(outFile.fd, dlRes.data);
      promptAction.showToast({ message: '已保存导出文件', duration: 1800 });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '保存文件失败', duration: 1800 });
      }
    } finally {
      if (outFile !== null) {
        try {
          await fileIo.close(outFile);
        } catch (_closeErr) {
          // Ignore close error
        }
      }
      this.savingPreviewImage = false;
    }
  }

  private getModelFeatureHint(m: ModelInfo): string {
    const hints: string[] = [];
    if (m.supportsVision) {
      hints.push('支持识图');
    }
    if (m.contextWindow >= 100000) {
      hints.push('长文本');
    }
    return hints.join(' · ');
  }

  private getModelDisplayName(m: ModelInfo): string {
    if (m.displayName.trim().length > 0) {
      return m.displayName.trim();
    }
    return '智能模型';
  }

  private getPhaseStatusLabel(): string {
    const label: string = humanizeStageStatus(this.turnStatus, this.turnDetail);
    if (label.length > 0) {
      return label;
    }
    if (this.streaming) {
      return '正在处理你的请求…';
    }
    return '';
  }

  private shouldShowStatusStrip(): boolean {
    if (!this.streaming) {
      return false;
    }
    // Avoid duplicating spinner when the active streaming message is already visible
    if (this.messages.length > 0) {
      const last: ChatMessage = this.messages[this.messages.length - 1];
      if (last.role === 'assistant' && last.streaming) {
        return false;
      }
    }
    return this.getPhaseStatusLabel().length > 0;
  }

  private fillComposerDraft(text: string): void {
    this.draftFillText = text;
    this.draftFillTick += 1;
  }

  private handleComposerSubmit(textToSend: string): void {
    if (this.streaming) {
      return;
    }
    if (textToSend.length === 0 && this.pendingMedia.length === 0) {
      return;
    }
    this.userScrolledUp = false;
    this.isAtBottom = true;
    const mediaToSend: MediaAttachment[] = this.pendingMedia.slice();
    this.pendingMedia = [];
    this.onSendMessage(textToSend, mediaToSend);
  }

  private handleOptionSend(text: string, media: MediaAttachment[]): void {
    if (this.streaming) {
      return;
    }
    this.userScrolledUp = false;
    this.isAtBottom = true;
    this.onSendMessage(text, media);
  }

  private removePendingMedia(index: number): void {
    triggerLightTap();
    const next: MediaAttachment[] = [];
    for (let i: number = 0; i < this.pendingMedia.length; i++) {
      if (i !== index) {
        next.push(this.pendingMedia[i]);
      }
    }
    this.pendingMedia = next;
  }

  private async pickAndUploadCameraPhoto(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const pickerProfile: cameraPicker.PickerProfile = {
        cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK
      };
      const result: cameraPicker.PickerResult = await cameraPicker.pick(
        ctx,
        [cameraPicker.PickerMediaType.PHOTO],
        pickerProfile
      );
      if (result.resultCode === 0 && result.resultUri !== undefined && result.resultUri.length > 0) {
        await this.uploadSelectedUris([result.resultUri], true);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '当前设备无法唤起系统相机', duration: 1800 });
      }
    }
  }

  private async pickAndUploadImages(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const opts: photoAccessHelper.PhotoSelectOptions = new photoAccessHelper.PhotoSelectOptions();
      opts.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      opts.maxSelectNumber = 4;
      const photoPicker: photoAccessHelper.PhotoViewPicker = new photoAccessHelper.PhotoViewPicker();
      const result: photoAccessHelper.PhotoSelectResult = await photoPicker.select(opts);
      if (result.photoUris.length === 0) {
        return;
      }
      await this.uploadSelectedUris(result.photoUris, true);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统相册', duration: 1800 });
      }
    }
  }

  private async pickAndUploadFiles(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const opts: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = 4;
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(ctx);
      const uris: string[] = await docPicker.select(opts);
      if (uris.length === 0) {
        return;
      }
      await this.uploadSelectedUris(uris, false);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统文件选择器', duration: 1800 });
      }
    }
  }

  private async uploadSelectedUris(uris: string[], forceImage: boolean): Promise<void> {
    this.attachUploading = true;
    let uploadedCount: number = 0;
    let oversizedCount: number = 0;
    let failedCount: number = 0;

    for (let i: number = 0; i < uris.length; i++) {
      const uri: string = uris[i];
      const filename: string = extractFilenameFromUri(uri, forceImage);
      const mimeType: string = guessMimeTypeFromName(filename, forceImage);
      const readRes: UriReadResult = await readUriToArrayBufferAsync(uri);
      if (!readRes.ok) {
        if (readRes.oversized) {
          oversizedCount += 1;
        } else {
          failedCount += 1;
        }
        continue;
      }
      const uploadRes: ApiResult<MediaAttachment> = await this.api.uploadFile(filename, mimeType, readRes.buffer);
      if (uploadRes.ok && uploadRes.data !== null) {
        const next: MediaAttachment[] = this.pendingMedia.slice();
        next.push(uploadRes.data);
        this.pendingMedia = next;
        uploadedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    this.attachUploading = false;
    if (uploadedCount > 0) {
      this.closeActiveSheet();
      const extra: string = oversizedCount > 0 ? '（已跳过超过 20MB 的文件）' : '';
      promptAction.showToast({ message: '已添加 ' + uploadedCount.toString() + ' 个附件' + extra, duration: 1800 });
    } else if (oversizedCount > 0) {
      promptAction.showToast({ message: '单个文件不能超过 20MB', duration: 2000 });
    } else if (failedCount > 0) {
      promptAction.showToast({ message: '上传附件失败，请稍后重试', duration: 2000 });
    }
  }

  @Builder
  EmptyWelcomeBuilder() {
    Scroll() {
      Column({ space: 20 }) {
        Column({ space: 10 }) {
          Image($r('app.media.ic_brand_mark'))
            .width(52)
            .height(52)
            .borderRadius(14)
            .objectFit(ImageFit.Contain)

          Text('你好，今天想推进什么？')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          Text('让复杂，从简。')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .margin({ top: 44, bottom: 8 })

        Column({ space: 10 }) {
          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[0])
            this.QuickPromptCardBuilder(this.quickPrompts[1])
          }
          .width('100%')

          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[2])
            this.QuickPromptCardBuilder(this.quickPrompts[3])
          }
          .width('100%')
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      }
      .width('100%')
      .constraintSize({ maxWidth: 768 })
      .padding({ bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  QuickPromptCardBuilder(card: QuickPromptCard) {
    Column({ space: 6 }) {
      Text(card.tag)
        .fontSize(11)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.accent)
        .padding({ left: 7, right: 7, top: 2, bottom: 2 })
        .borderRadius(4)
        .backgroundColor(this.colors.accentSoft)

      Text(card.title)
        .fontSize(13.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })

      Text(card.desc)
        .fontSize(12)
        .fontColor(this.colors.faint)
        .lineHeight(17)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .layoutWeight(1)
    .alignItems(HorizontalAlign.Start)
    .padding(12)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      triggerLightTap();
      this.fillComposerDraft(card.prompt);
    })
  }

  @Builder
  ModelPickerSheetBuilder() {
    // Clean model selector: model display name + concise Chinese capability tags + check icon only
    // Zero engine name, zero 6-tier effort buttons, zero cost multiplier, zero technical ID
    Column({ space: 14 }) {
      Row() {
        Text('选择模型')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('关闭')
          .fontSize(14)
          .fontColor(this.colors.muted)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerLightTap();
            this.closeActiveSheet();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Scroll() {
        Column({ space: 8 }) {
          if (this.models.length === 0) {
            Text('当前将使用默认智能模型为你服务。')
              .fontSize(13.5)
              .fontColor(this.colors.faint)
              .padding({ top: 16, bottom: 16 })
          } else {
            ForEach(this.models, (m: ModelInfo) => {
              Row({ space: 10 }) {
                Column({ space: 4 }) {
                  Row({ space: 6 }) {
                    Text(this.getModelDisplayName(m))
                      .fontSize(15)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(m.locked ? this.colors.faint : this.colors.fg)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    if (m.degraded) {
                      Text('当前较繁忙')
                        .fontSize(10.5)
                        .fontColor(this.colors.warning)
                        .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        .backgroundColor(this.colors.warningSoft)
                        .borderRadius(4)
                    }
                  }
                  .alignItems(VerticalAlign.Center)

                  if (this.getModelFeatureHint(m).length > 0) {
                    Text(this.getModelFeatureHint(m))
                      .fontSize(12)
                      .fontColor(this.colors.faint)
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                if (this.selectedModelId === m.id) {
                  Image($r('app.media.ic_nav_check'))
                    .width(18)
                    .height(18)
                    .fillColor(this.colors.accent)
                } else if (m.locked) {
                  Text(m.minPlanName.length > 0 ? m.minPlanName : '未解锁')
                    .fontSize(11.5)
                    .fontColor(this.colors.faint)
                }
              }
              .width('100%')
              .padding({ left: 14, right: 14, top: 12, bottom: 12 })
              .borderRadius(12)
              .backgroundColor(this.selectedModelId === m.id ? this.colors.accentSoft : this.colors.bg)
              .border({
                width: 1,
                color: this.selectedModelId === m.id ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                if (!m.locked) {
                  triggerConfirmTap();
                  this.closeActiveSheet();
                  this.onSelectModel(m.id, this.selectedEffort);
                }
              })
            }, (m: ModelInfo) => m.id)
          }
        }
        .width('100%')
      }
      .width('100%')
      .constraintSize({ maxHeight: 360 })
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  AttachmentSheetBuilder() {
    // 3 native media actions: 拍照 + 相册图片 + 选择文件 (no environment switcher)
    Column({ space: 14 }) {
      Row() {
        Text('添加附件')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        if (this.attachUploading) {
          Row({ space: 6 }) {
            LoadingProgress()
              .width(14)
              .height(14)
              .color(this.colors.accent)
            Text('正在上传…')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
          }
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row({ space: 10 }) {
        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_camera'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('拍照')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadCameraPhoto();
        })

        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_image'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('相册图片')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadImages();
        })

        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_file'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('选择文件')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadFiles();
        })
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 24 })
  }

  @Builder
  MessageMenuSheetBuilder() {
    Column({ space: 10 }) {
      Row() {
        Text('消息操作')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('取消')
          .fontSize(14)
          .fontColor(this.colors.muted)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerLightTap();
            this.closeActiveSheet();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row({ space: 10 }) {
        Image($r('app.media.ic_nav_copy'))
          .width(18)
          .height(18)
          .fillColor(this.colors.fg)
        Text(this.menuTargetMsg !== null && this.menuTargetMsg.role === 'user' ? '复制内容' : '复制干净正文')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)
      }
      .width('100%')
      .height(48)
      .padding({ left: 14, right: 14 })
      .backgroundColor(this.colors.bg)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.copyMenuCleanText();
      })

      if (!this.streaming && this.menuTargetMsg !== null && !isCallbackRow(this.menuTargetMsg)) {
        Row({ space: 10 }) {
          Image($r('app.media.ic_nav_refresh'))
            .width(18)
            .height(18)
            .fillColor(this.colors.accent)
          Text(this.menuTargetMsg.role === 'user' ? '重新发送' : '重新生成回答')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .layoutWeight(1)
        }
        .width('100%')
        .height(48)
        .padding({ left: 14, right: 14 })
        .backgroundColor(this.colors.bg)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.resendMenuMessage();
        })
      }
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 24 })
  }

  @Builder
  ActiveSheetBuilder() {
    if (this.activeSheet === 'model') {
      this.ModelPickerSheetBuilder()
    } else if (this.activeSheet === 'attach') {
      this.AttachmentSheetBuilder()
    } else if (this.activeSheet === 'msg_menu') {
      this.MessageMenuSheetBuilder()
    }
  }

  @Builder
  ImagePreviewOverlayBuilder() {
    if (this.previewImageUrl.length > 0) {
      Stack({ alignContent: Alignment.TopStart }) {
        Column()
          .width('100%')
          .height('100%')
          .backgroundColor('#F2000000')
          .onClick(() => {
            this.closeImagePreview();
          })

        Column() {
          Image(this.previewImageUrl)
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .scale({ x: this.previewScale, y: this.previewScale })
            .translate({ x: this.previewOffsetX, y: this.previewOffsetY })
            .gesture(
              GestureGroup(
                GestureMode.Parallel,
                PinchGesture({ fingers: 2 })
                  .onActionStart(() => {
                    this.previewPinchBase = this.previewScale;
                  })
                  .onActionUpdate((event: GestureEvent) => {
                    let nextScale: number = this.previewPinchBase * event.scale;
                    if (nextScale < 0.8) {
                      nextScale = 0.8;
                    } else if (nextScale > 4.0) {
                      nextScale = 4.0;
                    }
                    this.previewScale = nextScale;
                  })
                  .onActionEnd(() => {
                    if (this.previewScale < 1.05) {
                      const anim: AnimateParam = { duration: 180, curve: Curve.FastOutSlowIn };
                      animateTo(anim, () => {
                        this.previewScale = 1.0;
                        this.previewOffsetX = 0;
                        this.previewOffsetY = 0;
                      });
                      this.previewPinchBase = 1.0;
                    } else {
                      this.previewPinchBase = this.previewScale;
                    }
                  }),
                TapGesture({ count: 2 })
                  .onAction(() => {
                    this.togglePreviewDoubleTapZoom();
                  }),
                PanGesture({ fingers: 1, distance: 6 })
                  .onActionStart(() => {
                    this.previewPanStartX = this.previewOffsetX;
                    this.previewPanStartY = this.previewOffsetY;
                  })
                  .onActionUpdate((event: GestureEvent) => {
                    if (this.previewScale > 1.05) {
                      this.previewOffsetX = this.previewPanStartX + event.offsetX;
                      this.previewOffsetY = this.previewPanStartY + event.offsetY;
                    }
                  })
              )
            )
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .padding({ top: this.topInsetVp + 60, bottom: this.bottomInsetVp + 76, left: 12, right: 12 })
        .clip(true)

        // Floating glass top bar respecting front camera punch-hole safe area (topInsetVp)
        Row({ space: 10 }) {
          Text(this.previewImageTitle.length > 0 ? this.previewImageTitle : '图片预览')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Text('关闭')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .padding({ left: 12, right: 12, top: 6, bottom: 6 })
            .backgroundColor('#2EFFFFFF')
            .borderRadius(999)
            .border({ width: 0.5, color: '#33FFFFFF' })
            .onClick(() => {
              triggerLightTap();
              this.closeImagePreview();
            })
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: this.topInsetVp + 10, bottom: 10 })
        .backgroundColor('#99111112')
        .alignItems(VerticalAlign.Center)

        // Bottom centered .oc-surface-glass capsule action bar (zoom % / save export / copy link)
        Column() {
          Row({ space: 6 }) {
            Text(this.getPreviewZoomLabel())
              .fontSize(12)
              .fontFamily('monospace')
              .fontWeight(FontWeight.Medium)
              .fontColor('#F5F5F4')
              .padding({ left: 11, right: 11, top: 7, bottom: 7 })
              .borderRadius(999)
              .backgroundColor('#24FFFFFF')
              .onClick(() => {
                this.togglePreviewDoubleTapZoom();
              })

            Row({ space: 5 }) {
              if (this.savingPreviewImage) {
                LoadingProgress()
                  .width(12)
                  .height(12)
                  .color('#FFFFFF')
              }
              Text(this.savingPreviewImage ? '保存中…' : '保存导出')
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor('#FFFFFF')
            }
            .padding({ left: 12, right: 12, top: 7, bottom: 7 })
            .borderRadius(999)
            .backgroundColor('#24FFFFFF')
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.savePreviewImageWithPicker();
            })

            Text('复制链接')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FFFFFF')
              .padding({ left: 12, right: 12, top: 7, bottom: 7 })
              .borderRadius(999)
              .backgroundColor('#24FFFFFF')
              .onClick(() => {
                this.copyPreviewImageLink();
              })
          }
          .padding({ left: 6, right: 6, top: 5, bottom: 5 })
          .borderRadius(999)
          .backgroundColor('#CC1E1E21')
          .border({ width: 1, color: '#2EFFFFFF' })
          .alignItems(VerticalAlign.Center)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .position({ x: 0, y: '100%' })
        .translate({ y: -(this.bottomInsetVp + 62) })
      }
      .width('100%')
      .height('100%')
    }
  }

  @Builder
  VideoPlayerOverlayBuilder() {
    if (this.videoPreviewUrl.length > 0) {
      Stack({ alignContent: Alignment.TopStart }) {
        Column()
          .width('100%')
          .height('100%')
          .backgroundColor('#F20D0E12')

        Column() {
          Video({
            src: this.videoPreviewUrl,
            controller: this.videoController
          })
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .autoPlay(true)
            .controls(true)
            .onError(() => {
              promptAction.showToast({ message: '视频播放失败，请稍后重试', duration: 2000 });
            })
        }
        .width('100%')
        .height('100%')
        .padding({ top: this.topInsetVp + 54, bottom: this.bottomInsetVp + 16 })

        Row({ space: 10 }) {
          Text(this.videoPreviewTitle)
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Text('关闭')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .padding({ left: 12, right: 12, top: 6, bottom: 6 })
            .backgroundColor('#2EFFFFFF')
            .borderRadius(999)
            .onClick(() => {
              triggerLightTap();
              this.closeVideoPreview();
            })
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: this.topInsetVp + 10, bottom: 10 })
        .backgroundColor('#99111112')
        .alignItems(VerticalAlign.Center)
      }
      .width('100%')
      .height('100%')
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Column({ space: 0 }) {
        // Gentle SESSION_COMPACT_IN_PROGRESS status banner (.oc-status-banner-warning)
        if (this.turnStatus === 'compacting') {
          Column() {
            Row({ space: 8 }) {
              LoadingProgress()
                .width(13)
                .height(13)
                .color(this.colors.warning)
              Text(this.turnDetail.length > 0 ? this.turnDetail : '正在整理长对话，请稍候。')
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.warning)
                .maxLines(2)
                .layoutWeight(1)
            }
            .width('100%')
            .constraintSize({ maxWidth: 768 })
            .padding({ left: 12, right: 12, top: 8, bottom: 8 })
            .backgroundColor(this.colors.statusBannerWarnBg)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.statusBannerWarnBorder })
            .alignItems(VerticalAlign.Center)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Center)
          .padding({ left: 14, right: 14, top: 8, bottom: 2 })
        }

        // Message List or Empty Welcome State + Centered Glass Scroll-to-Bottom Button
        if (this.messages.length === 0) {
          this.EmptyWelcomeBuilder()
        } else {
          Stack({ alignContent: Alignment.Bottom }) {
            List({ space: 18, scroller: this.listScroller }) {
              LazyForEach(this.messageDataSource, (msg: ChatMessage) => {
                ListItem() {
                  Column() {
                    Column() {
                      ChatMessageItem({
                        api: this.api,
                        msgKey: this.getStableMsgKey(msg),
                        initialMsg: msg,
                        getMessageByKey: (key: string): ChatMessage | null => {
                          return this.findMessageByKey(key);
                        },
                        onSendMessage: (text: string, media: MediaAttachment[]) => {
                          this.handleOptionSend(text, media);
                        },
                        onRetryUserMessage: (failedMsg: ChatMessage) => {
                          this.onRetryUserMessage(failedMsg);
                        },
                        onRegenerateMessage: (asstMsg: ChatMessage) => {
                          this.onRegenerateMessage(asstMsg);
                        },
                        onOpenExploreRoute: (path: string, title: string) => {
                          this.onOpenExploreRoute(path, title);
                        },
                        onPreviewImage: (signedUrl: string, title: string) => {
                          this.openImagePreview(signedUrl, title);
                        },
                        onOpenVideoPlayer: (signedUrl: string, title: string) => {
                          this.openVideoPreview(signedUrl, title);
                        },
                        onToggleAudioPlay: (signedUrl: string, title: string) => {
                          this.toggleAudioPlayback(signedUrl, title);
                        },
                        onOpenMessageMenu: (targetMsg: ChatMessage, cleanText: string) => {
                          this.openMessageMenu(targetMsg, cleanText);
                        },
                        onRespondPermission: (
                          requestId: string,
                          allow: boolean,
                          message: string,
                          answers: Map<string, string>
                        ) => {
                          this.onRespondPermission(requestId, allow, message, answers);
                        }
                      })
                    }
                    .width('100%')
                    .constraintSize({ maxWidth: this.getReadingColumnMaxWidth() })
                  }
                  .width('100%')
                  .alignItems(HorizontalAlign.Center)
                }
              }, (msg: ChatMessage) => this.getStableMsgKey(msg))
            }
            .cachedCount(4)
            .width('100%')
            .height('100%')
            .padding({ top: 14, bottom: 12 })
            .scrollBar(BarState.Off)
            .edgeEffect(EdgeEffect.Spring)
            .onScrollIndex((start: number, end: number) => {
              this.handleListScrollIndex(start, end);
            })
            .onWillScroll((scrollOffset: number, scrollState: ScrollState) => {
              this.handleListWillScroll(scrollOffset, scrollState);
            })
            .onReachEnd(() => {
              this.userScrolledUp = false;
              this.isAtBottom = true;
            })

            // Centered .oc-surface-glass scroll-to-bottom circular button (+ restrained .oc-manus-orb when streaming)
            if (!this.isAtBottom) {
              Stack({ alignContent: Alignment.Center }) {
                Image($r('app.media.ic_nav_chevron_down'))
                  .width(18)
                  .height(18)
                  .fillColor(this.colors.fg)

                if (this.streaming) {
                  Circle()
                    .width(7)
                    .height(7)
                    .fill(this.colors.accent)
                    .position({ x: 28, y: 5 })
                }
              }
              .width(38)
              .height(38)
              .borderRadius(19)
              .backgroundColor(this.colors.glassBg)
              .border({ width: 1, color: this.colors.glassBorder })
              .shadow({
                radius: 14,
                color: this.colors.shadowPop,
                offsetX: 0,
                offsetY: 3
              })
              .margin({ bottom: 10 })
              .onClick(() => {
                this.scrollToBottomNow();
              })
            }
          }
          .width('100%')
          .layoutWeight(1)
        }

        // Subtle Live Phase Status Strip (only when no active streaming message bubble is visible yet)
        if (this.shouldShowStatusStrip() && this.turnStatus !== 'compacting') {
          Column() {
            Row({ space: 8 }) {
              LoadingProgress()
                .width(13)
                .height(13)
                .color(this.colors.accent)
              Text(this.getPhaseStatusLabel())
                .fontSize(12)
                .fontColor(this.colors.muted)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
            }
            .width('100%')
            .constraintSize({ maxWidth: 768 })
            .padding({ left: 18, right: 18, top: 4, bottom: 6 })
            .alignItems(VerticalAlign.Center)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Center)
        }

        // Next Prediction Chips
        if (this.nextSuggestions.length > 0) {
          Column() {
            Scroll() {
              Row({ space: 8 }) {
                ForEach(this.nextSuggestions, (chip: string, chipIdx: number) => {
                  Text(chip)
                    .fontSize(12.5)
                    .fontColor(this.colors.muted)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .constraintSize({ maxWidth: 260 })
                    .padding({ left: 12, right: 12, top: 7, bottom: 7 })
                    .backgroundColor(this.colors.surface)
                    .borderRadius(999)
                    .border({ width: 1, color: this.colors.border })
                    .onClick(() => {
                      triggerLightTap();
                      this.fillComposerDraft(chip);
                    })
                }, (chip: string, chipIdx: number) => 'next_' + chipIdx.toString() + '_' + chip)
              }
              .padding({ left: 14, right: 14 })
            }
            .width('100%')
            .constraintSize({ maxWidth: 768 })
            .scrollable(ScrollDirection.Horizontal)
            .scrollBar(BarState.Off)
          }
          .width('100%')
          .alignItems(HorizontalAlign.Center)
          .margin({ bottom: 8 })
        }

        // 22vp Floating Input Dock (.oc-composer-dock + .oc-composer-tray)
        ChatComposerBar({
          colors: this.colors,
          bottomInsetVp: this.bottomInsetVp,
          streaming: this.streaming,
          supportsDeepThinking: this.isSelectedModelSupportingDeepThinking(),
          deepThinkingEnabled: this.isDeepThinkingEnabled(),
          pendingMedia: this.pendingMedia,
          externalDraftText: this.draftFillText,
          externalDraftTick: this.draftFillTick,
          onOpenAttach: () => {
            this.openAttachSheet();
          },
          onToggleDeepThinking: () => {
            this.toggleDeepThinking();
          },
          onRemovePendingMedia: (idx: number) => {
            this.removePendingMedia(idx);
          },
          onSubmitDraft: (text: string) => {
            this.handleComposerSubmit(text);
          },
          onStopGeneration: () => {
            this.onStopGeneration();
          }
        })
      }
      .width('100%')
      .height('100%')
      .backgroundColor(this.colors.bg)

      // Hidden native audio Video element (only mounted while audio is active; stopped on session switch/destroy)
      if (this.playingAudioUrl.length > 0) {
        Video({
          src: this.playingAudioUrl,
          controller: this.audioController
        })
          .width(1)
          .height(1)
          .opacity(0)
          .hitTestBehavior(HitTestMode.None)
          .autoPlay(true)
          .controls(false)
          .onPrepared((event) => {
            if (event !== undefined && event !== null) {
              this.playingAudioDurSec = event.duration;
            }
          })
          .onUpdate((event) => {
            if (event !== undefined && event !== null) {
              this.playingAudioCurSec = event.time;
            }
          })
          .onFinish(() => {
            this.stopAudioPlayback();
          })
          .onError(() => {
            this.stopAudioPlayback();
            promptAction.showToast({ message: '音频播放失败', duration: 1600 });
          })
      }

      this.ImagePreviewOverlayBuilder()
      this.VideoPlayerOverlayBuilder()
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .bindSheet(this.sheetVisible, this.ActiveSheetBuilder(), this.buildSheetOptions())
  }
}
