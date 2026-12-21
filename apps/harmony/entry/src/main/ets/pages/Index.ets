import { common } from '@kit.AbilityKit';
import { promptAction, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  ChatMessage,
  ChatProject,
  LiveUnitsResult,
  MediaAttachment,
  ModelInfo,
  PendingDecision,
  PermissionRequestItem,
  SessionMeta,
  SessionPage,
  UserProfile
} from '../model/Models';
import { ClarvyStore } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { ChatStreamController, StreamListener } from '../net/ChatStreamController';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { setHapticsEnabled, triggerConfirmTap, triggerLightTap } from '../utils/Haptics';
import { LoginView } from '../components/LoginView';
import { SidebarDrawer } from '../components/SidebarDrawer';
import { ChatView, clearAssistantParseCache } from '../components/ChatView';
import { TasksView } from '../components/TasksView';
import { WorkbenchView } from '../components/WorkbenchView';
import { SettingsView } from '../components/SettingsView';

@Entry
@Component
struct Index {
  @StorageProp('clarvy_system_dark') @Watch('onSystemDarkChanged') systemDark: boolean = false;
  @StorageProp('clarvy_top_inset_vp') topInsetVp: number = 0;
  @StorageProp('clarvy_bottom_inset_vp') bottomInsetVp: number = 0;
  @StorageProp('clarvy_keyboard_height_vp') @Watch('onKeyboardHeightChanged') keyboardHeightVp: number = 0;
  @StorageProp('clarvy_foreground_tick') @Watch('onForegroundTickChange') foregroundTick: number = 0;

  @State ready: boolean = false;
  @State loggedIn: boolean = false;
  @State themeMode: string = 'system';
  @State colors: ThemeColors = resolveThemeColors('system', false);
  @State animatedKbPaddingVp: number = 0;

  @State activeTab: number = 0; // 0: Chat, 1: Tasks, 2: Workbench, 3: Settings
  @State drawerVisible: boolean = false;
  @State moreMenuVisible: boolean = false;

  @State userDisplayName: string = '从简用户';
  @State userEmail: string = '';
  @State userCredits: string = '0.00';

  @State sessions: SessionMeta[] = [];
  @State hasMoreSessions: boolean = false;
  @State loadingMoreSessions: boolean = false;
  @State remoteSearchSessions: SessionMeta[] = [];
  @State isRemoteSearchActive: boolean = false;
  @State projects: ChatProject[] = [];
  @State models: ModelInfo[] = [];
  @State activeSessionId: string = '';
  @State messages: ChatMessage[] = [];
  @State messageTick: number = 0;
  @State changedMsgId: string = '';
  @State streaming: boolean = false;
  @State connectionState: string = 'DISCONNECTED';
  @State turnStatus: string = '';
  @State turnDetail: string = '';
  @State selectedModelId: string = '';
  @State selectedEffort: string = '';
  @State openModelPickerTick: number = 0;

  @State pendingApprovalCount: number = 0;
  @State tasksRefreshTick: number = 0;
  @State workbenchRoute: string = '/';
  @State workbenchReloadTick: number = 0;
  @State workbenchBackTick: number = 0;
  @State workbenchOpenRouteTick: number = 0;
  @State workbenchMounted: boolean = false;

  private store: ClarvyStore = new ClarvyStore();
  private api: ClarvyApiClient = new ClarvyApiClient(this.store);
  private stream: ChatStreamController = new ChatStreamController(this.api);
  private searchTimerId: number = -1;
  private searchSeq: number = 0;
  private loadSessionSeq: number = 0;
  private sessionsNextCursor: number = 0;
  private workbenchCanGoBack: boolean = false;
  private lastBackPressMs: number = 0;
  private edgeSwipeActive: boolean = false;

  aboutToAppear(): void {
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    this.bootstrapApp(context);
  }

  aboutToDisappear(): void {
    if (this.searchTimerId !== -1) {
      clearTimeout(this.searchTimerId);
      this.searchTimerId = -1;
    }
    this.stream.setListener(null);
    this.stream.disconnect();
  }

  onBackPress(): boolean {
    if (!this.loggedIn) {
      return false;
    }
    if (this.drawerVisible) {
      this.drawerVisible = false;
      triggerLightTap();
      return true;
    }
    if (this.moreMenuVisible) {
      this.moreMenuVisible = false;
      triggerLightTap();
      return true;
    }
    if (this.activeTab === 2 && this.workbenchCanGoBack) {
      this.workbenchBackTick += 1;
      triggerLightTap();
      return true;
    }
    if (this.activeTab !== 0) {
      this.activeTab = 0;
      triggerLightTap();
      return true;
    }
    const now: number = Date.now();
    if (now - this.lastBackPressMs < 2000) {
      return false;
    }
    this.lastBackPressMs = now;
    promptAction.showToast({ message: '再滑一次退出从简', duration: 1800 });
    return true;
  }

  onSystemDarkChanged(): void {
    this.colors = resolveThemeColors(this.themeMode, this.systemDark);
    this.syncSystemBarTheme();
  }

  onKeyboardHeightChanged(): void {
    const target: number = this.keyboardHeightVp > 0 ? this.keyboardHeightVp : 0;
    const animParam: AnimateParam = { duration: 200, curve: Curve.FastOutSlowIn };
    animateTo(animParam, () => {
      this.animatedKbPaddingVp = target;
    });
  }

  onForegroundTickChange(): void {
    if (this.loggedIn && this.foregroundTick > 0) {
      this.stream.onAppForeground();
    }
  }

  private syncSystemBarTheme(): void {
    const isDark: boolean = this.colors.dark;
    const props: window.SystemBarProperties = {
      statusBarColor: '#00000000',
      navigationBarColor: '#00000000',
      statusBarContentColor: isDark ? '#F5F5F4' : '#1A1A1A',
      navigationBarContentColor: isDark ? '#F5F5F4' : '#1A1A1A'
    };
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      window.getLastWindow(ctx).then((win: window.Window) => {
        win.setWindowSystemBarProperties(props).catch(() => {});
      }).catch(() => {});
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        // Ignore window update failures in preview environments
      }
    }
  }

  private async bootstrapApp(context: common.UIAbilityContext): Promise<void> {
    await this.store.init(context);
    setHapticsEnabled(this.store.isHapticEnabled());
    this.themeMode = this.store.getThemeMode();
    this.colors = resolveThemeColors(this.themeMode, this.systemDark);
    this.syncSystemBarTheme();
    this.selectedModelId = this.store.getSelectedModelId();
    this.selectedEffort = this.store.getSelectedEffort();

    this.api.setAuthExpiredHandler((reason: string) => {
      this.handleAuthExpired(reason);
    });
    this.setupStreamListener();

    if (this.store.hasSession()) {
      this.hydrateCachedWorkspace();
      this.loggedIn = true;
      this.ready = true;
      this.syncWorkspaceData();
    } else {
      this.loggedIn = false;
      this.ready = true;
    }
  }

  private setupStreamListener(): void {
    const listener: StreamListener = {
      onConnectionStateChanged: (state: string, detail: string) => {
        this.connectionState = state;
        if (state === 'COLD_START' && detail.length > 0) {
          this.turnDetail = detail;
        } else if (state === 'READY' && !this.streaming) {
          this.turnDetail = '';
        }
      },
      onTurnStatusChanged: (sessionId: string, status: string, detail: string) => {
        if (sessionId === this.activeSessionId) {
          this.turnStatus = status;
          this.turnDetail = detail;
        }
      },
      onMessagesUpdated: (_sessionId: string, _msgs: ChatMessage[], _isStreaming: boolean) => {
        // Handled with precision changedMsgId via onMessageRevisionUpdated
      },
      onMessageRevisionUpdated: (sessionId: string, changedId: string, msgs: ChatMessage[], isStreaming: boolean) => {
        if (sessionId === this.activeSessionId) {
          this.messages = msgs.slice();
          this.streaming = isStreaming;
          this.changedMsgId = changedId;
          this.messageTick += 1;
          if (!isStreaming) {
            this.turnStatus = '';
            this.turnDetail = '';
          }
        }
        this.updateSessionRunStateLocal(sessionId, isStreaming ? 'running' : 'idle');
        if (!isStreaming) {
          this.store.scheduleSaveMessages(sessionId, msgs);
        }
      },
      onPermissionRequest: (sessionId: string, request: PermissionRequestItem) => {
        if (sessionId === this.activeSessionId) {
          this.changedMsgId = '';
          this.messageTick += 1;
          promptAction.showToast({
            message: request.isAskUserQuestion ? '从简需要你的补充回答' : '收到新的操作确认请求',
            duration: 2000
          });
        }
      },
      onPermissionSettled: (sessionId: string, requestId: string, behavior: string) => {
        if (sessionId === this.activeSessionId && requestId.length > 0) {
          this.changedMsgId = '';
          this.messageTick += 1;
        }
      },
      onErrorNotice: (sessionId: string, title: string, message: string) => {
        if (sessionId.length === 0 || sessionId === this.activeSessionId) {
          const text: string = title.length > 0 ? title + '：' + message : message;
          if (text.length > 0) {
            promptAction.showToast({ message: text, duration: 2400 });
          }
        }
      },
      onCostCharged: (balanceAfter: string) => {
        if (balanceAfter.length > 0) {
          this.userCredits = balanceAfter;
          const cachedUser: UserProfile | null = this.store.getUser();
          if (cachedUser !== null) {
            cachedUser.credits = balanceAfter;
            this.store.saveUser(cachedUser);
          }
        }
      },
      onNeedFullHistoryReload: (sessionId: string) => {
        if (sessionId === this.activeSessionId) {
          this.loadSessionMessages(sessionId, false);
        }
      }
    };
    this.stream.setListener(listener);
  }

  private hydrateCachedWorkspace(): void {
    const cachedUser: UserProfile | null = this.store.getUser();
    if (cachedUser !== null) {
      this.applyUserProfile(cachedUser);
    }
    const cachedSessions: SessionMeta[] = this.store.getCachedSessions();
    this.sessions = cachedSessions;
    const savedActiveId: string = this.store.getActiveSessionId();
    if (savedActiveId.length > 0) {
      this.activeSessionId = savedActiveId;
      const cachedMsgs: ChatMessage[] = this.store.getCachedMessages(savedActiveId);
      this.messages = cachedMsgs;
      this.stream.setActiveSession(savedActiveId, cachedMsgs);
      this.changedMsgId = '';
      this.messageTick += 1;
    } else if (cachedSessions.length > 0) {
      const first: SessionMeta = cachedSessions[0];
      this.activeSessionId = first.id;
      const cachedMsgs: ChatMessage[] = this.store.getCachedMessages(first.id);
      this.messages = cachedMsgs;
      this.stream.setActiveSession(first.id, cachedMsgs);
      this.changedMsgId = '';
      this.messageTick += 1;
    }
  }

  private applyUserProfile(user: UserProfile): void {
    this.userDisplayName = user.displayName.trim().length > 0
      ? user.displayName.trim()
      : (user.email.trim().length > 0 ? user.email.trim() : '从简用户');
    this.userEmail = user.email;
    this.userCredits = user.credits.length > 0 ? user.credits : '0.00';
  }

  private syncWorkspaceData(): void {
    this.stream.connect();

    this.api.fetchMe().then((res: ApiResult<UserProfile>) => {
      if (res.ok && res.data !== null) {
        this.applyUserProfile(res.data);
        this.store.saveUser(res.data);
      }
    }).catch(() => {});

    this.api.listModels().then((res: ApiResult<ModelInfo[]>) => {
      if (res.ok && res.data !== null) {
        this.models = res.data;
        if (this.selectedModelId.length === 0 && res.data.length > 0) {
          this.selectedModelId = res.data[0].id;
          this.store.setSelectedModelId(this.selectedModelId);
        }
      }
    }).catch(() => {});

    this.api.listProjects().then((res: ApiResult<ChatProject[]>) => {
      if (res.ok && res.data !== null) {
        this.projects = res.data;
      }
    }).catch(() => {});

    this.api.listSessionsPage(60, 0).then((res: ApiResult<SessionPage>) => {
      if (res.ok && res.data !== null) {
        const page: SessionPage = res.data;
        this.sessions = page.sessions;
        this.sessionsNextCursor = page.nextCursor;
        this.hasMoreSessions = page.hasMore;
        this.store.saveCachedSessions(page.sessions);
        if (this.activeSessionId.length === 0 && page.sessions.length > 0) {
          this.selectSession(page.sessions[0]);
        } else if (this.activeSessionId.length > 0 && !this.stream.isStreaming(this.activeSessionId)) {
          const activeMeta: SessionMeta | null = this.findSessionById(this.activeSessionId);
          const isRunning: boolean = activeMeta !== null && activeMeta.runState === 'running';
          this.loadSessionMessages(this.activeSessionId, isRunning);
        }
      }
    }).catch(() => {});

    this.api.listPendingDecisions().then((res: ApiResult<PendingDecision[]>) => {
      if (res.ok && res.data !== null) {
        this.pendingApprovalCount = res.data.length;
      }
    }).catch(() => {});
  }

  private findSessionById(sessionId: string): SessionMeta | null {
    for (let i: number = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].id === sessionId) {
        return this.sessions[i];
      }
    }
    return null;
  }

  private updateSessionRunStateLocal(sessionId: string, runState: string): void {
    let targetIdx: number = -1;
    for (let i: number = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].id === sessionId) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx < 0 || this.sessions[targetIdx].runState === runState) {
      return;
    }
    const next: SessionMeta[] = this.sessions.slice();
    const target: SessionMeta = next[targetIdx];
    target.runState = runState;
    target.lastAt = Date.now();
    target.updatedAt = target.lastAt;
    this.sessions = next;
  }

  private loadSessionMessages(sessionId: string, checkLiveUnits: boolean): void {
    const mySeq: number = ++this.loadSessionSeq;
    this.api.fetchSessionMessages(sessionId).then((res: ApiResult<ChatMessage[]>) => {
      if (mySeq !== this.loadSessionSeq || sessionId !== this.activeSessionId) {
        return;
      }
      if (this.stream.isStreaming(sessionId)) {
        return;
      }
      if (res.ok && res.data !== null) {
        const fetched: ChatMessage[] = res.data;
        this.messages = fetched;
        this.stream.setActiveSession(sessionId, fetched);
        this.store.scheduleSaveMessages(sessionId, fetched);
        this.changedMsgId = '';
        this.messageTick += 1;
      }
      if (checkLiveUnits) {
        this.api.fetchLiveUnitsDetail(sessionId).then((liveRes: ApiResult<LiveUnitsResult>) => {
          if (mySeq !== this.loadSessionSeq || sessionId !== this.activeSessionId) {
            return;
          }
          if (this.stream.isStreaming(sessionId)) {
            return;
          }
          if (liveRes.ok && liveRes.data !== null) {
            const live: LiveUnitsResult = liveRes.data;
            if (live.messages.length > 0 || live.openDispatch || live.resumeFrameSeq > 0) {
              this.stream.hydrateLiveUnits(sessionId, live);
              const hydrated: ChatMessage[] = this.stream.getSessionMessagesSnapshot(sessionId);
              if (hydrated.length > 0) {
                this.messages = hydrated.slice();
              }
              this.streaming = live.openDispatch || this.stream.isStreaming(sessionId);
              this.changedMsgId = '';
              this.messageTick += 1;
            }
          }
        }).catch(() => {});
      }
    }).catch(() => {});
  }

  private generateSessionId(): string {
    const tsPart: string = Date.now().toString(36);
    const randPart: string = Math.floor(Math.random() * 1679615).toString(36);
    return 'hm-' + tsPart + '-' + randPart;
  }

  private createNewSession(): void {
    this.loadSessionSeq += 1;
    this.activeTab = 0;
    this.activeSessionId = '';
    this.messages = [];
    this.streaming = false;
    this.turnStatus = '';
    this.turnDetail = '';
    this.stream.setActiveSession('', []);
    this.store.setActiveSessionId('');
    this.changedMsgId = '';
    this.messageTick += 1;
  }

  private ensureSessionForSend(firstText: string): string {
    if (this.activeSessionId.length > 0) {
      return this.activeSessionId;
    }
    const newId: string = this.generateSessionId();
    const now: number = Date.now();
    const cleanText: string = firstText.trim();
    const title: string = cleanText.length > 24
      ? cleanText.substring(0, 24) + '…'
      : (cleanText.length > 0 ? cleanText : '新对话');

    const meta: SessionMeta = new SessionMeta();
    meta.id = newId;
    meta.agentId = 'main';
    meta.title = title;
    meta.modelId = this.selectedModelId;
    meta.runState = 'running';
    meta.createdAt = now;
    meta.lastAt = now;
    meta.updatedAt = now;
    meta.messageCount = 1;

    const nextSessions: SessionMeta[] = [meta];
    for (let i: number = 0; i < this.sessions.length; i++) {
      nextSessions.push(this.sessions[i]);
    }
    this.sessions = nextSessions;
    this.activeSessionId = newId;
    this.store.setActiveSessionId(newId);
    this.store.saveCachedSessions(nextSessions);
    this.stream.setActiveSession(newId, []);
    this.api.createSession(newId, title, this.selectedModelId, '').catch(() => {});
    return newId;
  }

  private selectSession(session: SessionMeta): void {
    this.loadSessionSeq += 1;
    this.activeTab = 0;
    this.activeSessionId = session.id;
    this.store.setActiveSessionId(session.id);
    if (session.modelId.length > 0) {
      this.selectedModelId = session.modelId;
    }

    const liveStreaming: boolean = this.stream.isStreaming(session.id);
    if (liveStreaming) {
      const liveSnapshot: ChatMessage[] = this.stream.getSessionMessagesSnapshot(session.id);
      const initialMsgs: ChatMessage[] = liveSnapshot.length > 0
        ? liveSnapshot.slice()
        : this.store.getCachedMessages(session.id);
      this.messages = initialMsgs;
      this.streaming = true;
      this.stream.setActiveSession(session.id, initialMsgs);
      this.changedMsgId = '';
      this.messageTick += 1;
    } else {
      const cached: ChatMessage[] = this.store.getCachedMessages(session.id);
      this.messages = cached;
      this.streaming = false;
      this.turnStatus = '';
      this.turnDetail = '';
      this.stream.setActiveSession(session.id, cached);
      this.changedMsgId = '';
      this.messageTick += 1;
    }

    if (session.unread) {
      session.unread = false;
      this.sessions = this.sessions.slice();
      this.api.markSessionRead(session.id).catch(() => {});
    }

    if (!liveStreaming) {
      this.loadSessionMessages(session.id, session.runState === 'running');
    }
  }

  private handleSendMessage(text: string, media: MediaAttachment[]): void {
    const sid: string = this.ensureSessionForSend(text);
    if (this.stream.getState() === 'DISCONNECTED') {
      this.stream.connect();
    }
    this.streaming = true;
    this.turnStatus = 'starting';
    this.stream.sendMessage(sid, text, this.selectedModelId, this.selectedEffort, media);
  }

  private handleRetryUserMessage(failedMsg: ChatMessage): void {
    if (this.activeSessionId.length === 0 || this.streaming) {
      return;
    }
    if (this.stream.getState() === 'DISCONNECTED') {
      this.stream.connect();
    }
    this.streaming = true;
    this.turnStatus = 'starting';
    this.stream.retryUserMessage(this.activeSessionId, failedMsg, this.selectedModelId, this.selectedEffort);
  }

  private handleRegenerateMessage(assistantMsg: ChatMessage): void {
    if (this.activeSessionId.length === 0 || this.streaming) {
      return;
    }
    let targetIdx: number = -1;
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const cur: ChatMessage = this.messages[i];
      if (
        cur.id === assistantMsg.id ||
        (assistantMsg.localKey.length > 0 && cur.localKey === assistantMsg.localKey)
      ) {
        targetIdx = i;
        break;
      }
    }
    const startIdx: number = targetIdx > 0 ? targetIdx - 1 : this.messages.length - 1;
    let prevUser: ChatMessage | null = null;
    for (let j: number = startIdx; j >= 0; j--) {
      if (this.messages[j].role === 'user') {
        prevUser = this.messages[j];
        break;
      }
    }
    if (prevUser === null) {
      promptAction.showToast({ message: '未找到可重新生成的提问', duration: 1600 });
      return;
    }
    if (prevUser.status === 'error') {
      this.handleRetryUserMessage(prevUser);
      return;
    }
    const mediaCopy: MediaAttachment[] = [];
    for (let k: number = 0; k < prevUser.media.length; k++) {
      mediaCopy.push(prevUser.media[k].clone());
    }
    this.handleSendMessage(prevUser.text, mediaCopy);
  }

  private handleStopGeneration(): void {
    if (this.activeSessionId.length > 0) {
      this.stream.stopGeneration(this.activeSessionId);
      this.streaming = false;
      this.turnStatus = '';
      this.turnDetail = '';
    }
  }

  private handleSelectModel(modelId: string, effort: string): void {
    this.selectedModelId = modelId;
    this.selectedEffort = effort;
    this.store.setSelectedModelId(modelId);
    this.store.setSelectedEffort(effort);
    if (this.activeSessionId.length > 0 && modelId.length > 0) {
      this.api.patchSession(this.activeSessionId, null, modelId, null, null).catch(() => {});
    }
  }

  private handleRespondPermission(
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ): void {
    if (this.activeSessionId.length === 0) {
      return;
    }
    this.stream.respondPermission(this.activeSessionId, requestId, allow, message, answers);
  }

  private handleLoadMoreSessions(): void {
    if (this.loadingMoreSessions || !this.hasMoreSessions || this.sessionsNextCursor <= 0) {
      return;
    }
    this.loadingMoreSessions = true;
    const cursor: number = this.sessionsNextCursor;
    this.api.listSessionsPage(60, cursor).then((res: ApiResult<SessionPage>) => {
      this.loadingMoreSessions = false;
      if (res.ok && res.data !== null) {
        const page: SessionPage = res.data;
        this.mergeSessions(page.sessions);
        this.sessionsNextCursor = page.nextCursor;
        this.hasMoreSessions = page.hasMore;
      }
    }).catch(() => {
      this.loadingMoreSessions = false;
    });
  }

  private handleSearchQuery(query: string): void {
    if (this.searchTimerId !== -1) {
      clearTimeout(this.searchTimerId);
      this.searchTimerId = -1;
    }
    const mySearchSeq: number = ++this.searchSeq;
    const trimmed: string = query.trim();
    if (trimmed.length === 0) {
      this.isRemoteSearchActive = false;
      this.remoteSearchSessions = [];
      return;
    }
    this.isRemoteSearchActive = false;
    this.searchTimerId = setTimeout(() => {
      this.searchTimerId = -1;
      this.api.searchSessions(trimmed).then((res: ApiResult<SessionMeta[]>) => {
        if (mySearchSeq !== this.searchSeq) {
          return;
        }
        if (res.ok && res.data !== null) {
          this.remoteSearchSessions = res.data;
          this.isRemoteSearchActive = true;
        }
      }).catch(() => {});
    }, 350);
  }

  private mergeSessions(incoming: SessionMeta[]): void {
    const existingIds: Map<string, boolean> = new Map<string, boolean>();
    const merged: SessionMeta[] = [];
    for (let i: number = 0; i < this.sessions.length; i++) {
      existingIds.set(this.sessions[i].id, true);
      merged.push(this.sessions[i]);
    }
    for (let i: number = 0; i < incoming.length; i++) {
      if (!existingIds.has(incoming[i].id)) {
        merged.push(incoming[i]);
      }
    }
    this.sessions = merged;
  }

  private handleRenameSession(session: SessionMeta, newTitle: string): void {
    const next: SessionMeta[] = [];
    for (let i: number = 0; i < this.sessions.length; i++) {
      const item: SessionMeta = this.sessions[i];
      if (item.id === session.id) {
        item.title = newTitle;
        item.updatedAt = Date.now();
      }
      next.push(item);
    }
    this.sessions = next;
    if (this.isRemoteSearchActive) {
      const nextSearch: SessionMeta[] = [];
      for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
        const sItem: SessionMeta = this.remoteSearchSessions[i];
        if (sItem.id === session.id) {
          sItem.title = newTitle;
          sItem.updatedAt = Date.now();
        }
        nextSearch.push(sItem);
      }
      this.remoteSearchSessions = nextSearch;
    }
    this.store.saveCachedSessions(next);
    this.api.patchSession(session.id, newTitle, null, null, null).catch(() => {});
  }

  private handleTogglePinSession(session: SessionMeta): void {
    const targetPinned: boolean = !session.pinned;
    const next: SessionMeta[] = [];
    for (let i: number = 0; i < this.sessions.length; i++) {
      const item: SessionMeta = this.sessions[i];
      if (item.id === session.id) {
        item.pinned = targetPinned;
      }
      next.push(item);
    }
    this.sessions = next;
    if (this.isRemoteSearchActive) {
      const nextSearch: SessionMeta[] = [];
      for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
        const sItem: SessionMeta = this.remoteSearchSessions[i];
        if (sItem.id === session.id) {
          sItem.pinned = targetPinned;
        }
        nextSearch.push(sItem);
      }
      this.remoteSearchSessions = nextSearch;
    }
    this.store.saveCachedSessions(next);
    this.api.patchSession(session.id, null, null, targetPinned, null).catch(() => {});
  }

  private handleDeleteSession(session: SessionMeta): void {
    const next: SessionMeta[] = [];
    for (let i: number = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].id !== session.id) {
        next.push(this.sessions[i]);
      }
    }
    this.sessions = next;
    if (this.isRemoteSearchActive) {
      const nextSearch: SessionMeta[] = [];
      for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
        if (this.remoteSearchSessions[i].id !== session.id) {
          nextSearch.push(this.remoteSearchSessions[i]);
        }
      }
      this.remoteSearchSessions = nextSearch;
    }
    this.store.saveCachedSessions(next);
    this.api.deleteSession(session.id).catch(() => {});
    if (this.activeSessionId === session.id) {
      if (next.length > 0) {
        this.selectSession(next[0]);
      } else {
        this.createNewSession();
      }
    }
    promptAction.showToast({ message: '对话已删除', duration: 1500 });
  }

  private handleLoginSuccess(user: UserProfile, baseUrl: string): void {
    this.applyUserProfile(user);
    this.store.setBaseUrl(baseUrl);
    this.store.saveUser(user);
    this.loggedIn = true;
    this.activeTab = 0;
    this.syncWorkspaceData();
  }

  private handleAuthExpired(reason: string): void {
    this.loadSessionSeq += 1;
    this.stream.disconnect();
    clearAssistantParseCache();
    this.loggedIn = false;
    this.drawerVisible = false;
    this.moreMenuVisible = false;
    this.workbenchCanGoBack = false;
    this.workbenchMounted = false;
    this.workbenchOpenRouteTick = 0;
    this.sessions = [];
    this.hasMoreSessions = false;
    this.loadingMoreSessions = false;
    this.sessionsNextCursor = 0;
    this.remoteSearchSessions = [];
    this.isRemoteSearchActive = false;
    this.messages = [];
    this.activeSessionId = '';
    this.changedMsgId = '';
    const msg: string = reason.length > 0 ? reason : '登录状态已过期，请重新登录';
    promptAction.showToast({ message: msg, duration: 2400 });
  }

  private handleThemeModeChange(newMode: string): void {
    this.themeMode = newMode;
    this.colors = resolveThemeColors(newMode, this.systemDark);
    this.syncSystemBarTheme();
    this.store.setThemeMode(newMode);
  }

  private handleServerChange(newBaseUrl: string): void {
    this.store.setBaseUrl(newBaseUrl);
    this.stream.disconnect();
    this.workbenchReloadTick += 1;
    this.tasksRefreshTick += 1;
    this.syncWorkspaceData();
    promptAction.showToast({ message: '已切换服务并重新连接', duration: 1800 });
  }

  private handleLogoutComplete(): void {
    this.loadSessionSeq += 1;
    this.stream.disconnect();
    clearAssistantParseCache();
    this.drawerVisible = false;
    this.moreMenuVisible = false;
    this.workbenchCanGoBack = false;
    this.workbenchMounted = false;
    this.workbenchOpenRouteTick = 0;
    this.sessions = [];
    this.hasMoreSessions = false;
    this.loadingMoreSessions = false;
    this.sessionsNextCursor = 0;
    this.remoteSearchSessions = [];
    this.isRemoteSearchActive = false;
    this.projects = [];
    this.messages = [];
    this.activeSessionId = '';
    this.changedMsgId = '';
    this.streaming = false;
    this.pendingApprovalCount = 0;
    this.activeTab = 0;
    this.loggedIn = false;
  }

  private openWorkbenchAt(path: string): void {
    this.workbenchRoute = path.length > 0 ? path : '/';
    this.workbenchMounted = true;
    this.activeTab = 2;
    this.workbenchOpenRouteTick += 1;
  }

  private refreshCurrentSession(): void {
    if (this.activeSessionId.length === 0) {
      return;
    }
    const activeMeta: SessionMeta | null = this.findSessionById(this.activeSessionId);
    const isRunning: boolean = (activeMeta !== null && activeMeta.runState === 'running') || this.streaming;
    this.loadSessionMessages(this.activeSessionId, isRunning);
    promptAction.showToast({ message: '正在同步对话记录...', duration: 1400 });
  }

  private getTopBarTitle(): string {
    if (this.activeTab === 1) {
      return '任务与提醒';
    }
    if (this.activeTab === 2) {
      return '工作台';
    }
    if (this.activeTab === 3) {
      return '设置';
    }
    const current: SessionMeta | null = this.findSessionById(this.activeSessionId);
    if (current !== null && current.title.trim().length > 0) {
      return current.title.trim();
    }
    return '新对话';
  }

  private getCompactModelBadge(): string {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.selectedModelId) {
        const name: string = this.models[i].displayName.length > 0
          ? this.models[i].displayName
          : this.models[i].id;
        return name.length > 16 ? name.substring(0, 16) + '…' : name;
      }
    }
    if (this.selectedModelId.length > 0) {
      return this.selectedModelId.length > 16
        ? this.selectedModelId.substring(0, 16) + '…'
        : this.selectedModelId;
    }
    return '选择模型';
  }

  private hasDrawerIndicator(): boolean {
    return this.pendingApprovalCount > 0 || this.streaming;
  }

  private buildMoreMenuSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [300, SheetSize.MEDIUM],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.moreMenuVisible = false;
      }
    };
    return opts;
  }

  @Builder
  TopAppBarBuilder() {
    Column() {
      Row({ space: 6 }) {
        Stack({ alignContent: Alignment.Center }) {
          Column({ space: 4 }) {
            Column().width(18).height(1.8).backgroundColor(this.colors.fg).borderRadius(1)
            Column().width(14).height(1.8).backgroundColor(this.colors.fg).borderRadius(1)
            Column().width(18).height(1.8).backgroundColor(this.colors.fg).borderRadius(1)
          }
          .alignItems(HorizontalAlign.Start)

          if (this.hasDrawerIndicator()) {
            Circle()
              .width(6)
              .height(6)
              .fill(this.pendingApprovalCount > 0 ? this.colors.warning : this.colors.accent)
              .position({ x: 30, y: 10 })
          }
        }
        .width(44)
        .height(44)
        .borderRadius(10)
        .onClick(() => {
          triggerLightTap();
          this.drawerVisible = true;
        })

        Column({ space: 2 }) {
          Text(this.getTopBarTitle())
            .fontSize(15.5)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })

          if (this.activeTab === 0) {
            Row({ space: 4 }) {
              Circle()
                .width(5.5)
                .height(5.5)
                .fill(this.connectionState === 'READY'
                  ? this.colors.success
                  : (this.connectionState === 'DISCONNECTED' ? this.colors.statusIdle : this.colors.warning))
              Text(this.getCompactModelBadge())
                .fontSize(11)
                .fontColor(this.colors.faint)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text('▾')
                .fontSize(9.5)
                .fontColor(this.colors.faint)
            }
            .padding({ left: 7, right: 7, top: 1.5, bottom: 1.5 })
            .borderRadius(999)
            .backgroundColor(this.colors.bg)
            .border({ width: 0.5, color: this.colors.border })
            .onClick(() => {
              this.openModelPickerTick += 1;
            })
          }
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        if (this.activeTab === 0) {
          Row({ space: 2 }) {
            Text('+')
              .fontSize(22)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .width(40)
              .height(44)
              .textAlign(TextAlign.Center)
              .borderRadius(10)
              .onClick(() => {
                triggerLightTap();
                this.createNewSession();
              })

            Text('⋯')
              .fontSize(19)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.muted)
              .width(40)
              .height(44)
              .textAlign(TextAlign.Center)
              .borderRadius(10)
              .onClick(() => {
                triggerLightTap();
                this.moreMenuVisible = true;
              })
          }
        } else if (this.activeTab === 1) {
          Text('刷新')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ left: 10, right: 10 })
            .height(44)
            .textAlign(TextAlign.Center)
            .onClick(() => {
              triggerLightTap();
              this.tasksRefreshTick += 1;
            })
        } else if (this.activeTab === 2) {
          Text('刷新')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ left: 10, right: 10 })
            .height(44)
            .textAlign(TextAlign.Center)
            .onClick(() => {
              triggerLightTap();
              this.workbenchReloadTick += 1;
            })
        }
      }
      .width('100%')
      .height(52)
      .padding({ left: 6, right: 8 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.topInsetVp })
    .backgroundColor(this.colors.surface)
    .border({ width: { bottom: 0.5 }, color: this.colors.border })
  }

  @Builder
  BottomTabItemBuilder(tabIndex: number, glyph: string, label: string, badgeCount: number) {
    Column({ space: 3 }) {
      Column()
        .width(20)
        .height(2)
        .borderRadius(1)
        .backgroundColor(this.activeTab === tabIndex ? this.colors.accent : Color.Transparent)
        .margin({ bottom: 2 })

      Stack({ alignContent: Alignment.TopEnd }) {
        Text(glyph)
          .fontSize(18)
          .fontWeight(this.activeTab === tabIndex ? FontWeight.Bold : FontWeight.Regular)
          .fontColor(this.activeTab === tabIndex ? this.colors.accent : this.colors.faint)
          .padding({ left: 10, right: 10 })

        if (badgeCount > 0) {
          Text(badgeCount > 99 ? '99+' : badgeCount.toString())
            .fontSize(9.5)
            .fontWeight(FontWeight.Bold)
            .fontColor('#FFFFFF')
            .padding({ left: 4.5, right: 4.5, top: 1, bottom: 1 })
            .borderRadius(999)
            .backgroundColor(this.colors.warning)
        }
      }

      Text(label)
        .fontSize(11)
        .fontWeight(this.activeTab === tabIndex ? FontWeight.Medium : FontWeight.Regular)
        .fontColor(this.activeTab === tabIndex ? this.colors.fg : this.colors.faint)
    }
    .layoutWeight(1)
    .height(56)
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .onClick(() => {
      if (this.activeTab !== tabIndex) {
        triggerLightTap();
        if (tabIndex === 2) {
          this.workbenchMounted = true;
        }
        this.activeTab = tabIndex;
        if (tabIndex === 1) {
          this.tasksRefreshTick += 1;
        }
      }
    })
  }

  @Builder
  BottomNavBarBuilder() {
    Column() {
      Row() {
        this.BottomTabItemBuilder(0, '◈', '对话', 0)
        this.BottomTabItemBuilder(1, '☑', '任务', this.pendingApprovalCount)
        this.BottomTabItemBuilder(2, '⊞', '工作台', 0)
        this.BottomTabItemBuilder(3, '⚙', '设置', 0)
      }
      .width('100%')
      .height(56)
    }
    .width('100%')
    .padding({ bottom: this.bottomInsetVp })
    .backgroundColor(this.colors.surface)
    .border({ width: { top: 0.5 }, color: this.colors.border })
  }

  @Builder
  MoreMenuSheetBuilder() {
    Column({ space: 10 }) {
      Text('对话操作')
        .fontSize(15)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.colors.fg)
        .width('100%')
        .padding({ left: 4, bottom: 4 })

      Text('刷新当前对话')
        .width('100%')
        .height(46)
        .fontSize(14.5)
        .fontColor(this.colors.fg)
        .padding({ left: 14, right: 14 })
        .borderRadius(12)
        .backgroundColor(this.colors.bg)
        .onClick(() => {
          triggerLightTap();
          this.moreMenuVisible = false;
          this.refreshCurrentSession();
        })

      Text('整理并精简对话记录')
        .width('100%')
        .height(46)
        .fontSize(14.5)
        .fontColor(this.colors.fg)
        .padding({ left: 14, right: 14 })
        .borderRadius(12)
        .backgroundColor(this.colors.bg)
        .onClick(() => {
          triggerConfirmTap();
          this.moreMenuVisible = false;
          if (this.activeSessionId.length > 0) {
            this.stream.compactSession(this.activeSessionId);
            promptAction.showToast({ message: '正在整理当前对话...', duration: 1600 });
          } else {
            promptAction.showToast({ message: '当前还没有可整理的对话', duration: 1500 });
          }
        })

      Text('在工作台中打开')
        .width('100%')
        .height(46)
        .fontSize(14.5)
        .fontColor(this.colors.fg)
        .padding({ left: 14, right: 14 })
        .borderRadius(12)
        .backgroundColor(this.colors.bg)
        .onClick(() => {
          triggerLightTap();
          this.moreMenuVisible = false;
          this.openWorkbenchAt('/');
        })
    }
    .width('100%')
    .padding({
      left: 18,
      right: 18,
      top: 8,
      bottom: this.bottomInsetVp + 20
    })
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      if (!this.ready) {
        Column({ space: 12 }) {
          Stack({ alignContent: Alignment.Center }) {
            Column()
              .width(52)
              .height(52)
              .borderRadius(14)
              .linearGradient({
                angle: 135,
                colors: [
                  ['#7EC2FF', 0.0],
                  ['#2C84EC', 1.0]
                ]
              })
            Text('C')
              .fontSize(26)
              .fontWeight(FontWeight.Bold)
              .fontColor('#F7F8FA')
          }
          .width(52)
          .height(52)

          Text('从简')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.bg)
      } else if (!this.loggedIn) {
        LoginView({
          api: this.api,
          store: this.store,
          colors: this.colors,
          topInsetVp: this.topInsetVp,
          bottomInsetVp: this.bottomInsetVp,
          onLoginSuccess: (user: UserProfile, baseUrl: string) => {
            this.handleLoginSuccess(user, baseUrl);
          }
        })
      } else {
        Stack({ alignContent: Alignment.TopStart }) {
          Column({ space: 0 }) {
            this.TopAppBarBuilder()

            Stack() {
              Column() {
                ChatView({
                  api: this.api,
                  colors: this.colors,
                  messages: this.messages,
                  messageTick: this.messageTick,
                  changedMsgId: this.changedMsgId,
                  streaming: this.streaming,
                  turnStatus: this.turnStatus,
                  turnDetail: this.turnDetail,
                  connectionState: this.connectionState,
                  models: this.models,
                  selectedModelId: this.selectedModelId,
                  selectedEffort: this.selectedEffort,
                  openModelPickerTick: this.openModelPickerTick,
                  onSendMessage: (text: string, media: MediaAttachment[]) => {
                    this.handleSendMessage(text, media);
                  },
                  onStopGeneration: () => {
                    this.handleStopGeneration();
                  },
                  onSelectModel: (modelId: string, effort: string) => {
                    this.handleSelectModel(modelId, effort);
                  },
                  onRetryUserMessage: (failedMsg: ChatMessage) => {
                    this.handleRetryUserMessage(failedMsg);
                  },
                  onRegenerateMessage: (asstMsg: ChatMessage) => {
                    this.handleRegenerateMessage(asstMsg);
                  },
                  onOpenWorkbench: (path: string) => {
                    this.openWorkbenchAt(path);
                  },
                  onRespondPermission: (
                    requestId: string,
                    allow: boolean,
                    message: string,
                    answers: Map<string, string>
                  ) => {
                    this.handleRespondPermission(requestId, allow, message, answers);
                  }
                })
              }
              .width('100%')
              .height('100%')
              .visibility(this.activeTab === 0 ? Visibility.Visible : Visibility.None)

              if (this.activeTab === 1) {
                TasksView({
                  api: this.api,
                  colors: this.colors,
                  refreshTick: this.tasksRefreshTick,
                  onPendingCountChange: (count: number) => {
                    this.pendingApprovalCount = count;
                  },
                  onOpenInWorkbench: (path: string) => {
                    this.openWorkbenchAt(path);
                  }
                })
              }

              if (this.workbenchMounted || this.activeTab === 2) {
                Column() {
                  WorkbenchView({
                    api: this.api,
                    colors: this.colors,
                    targetRoute: this.workbenchRoute,
                    reloadTick: this.workbenchReloadTick,
                    backTick: this.workbenchBackTick,
                    openRouteTick: this.workbenchOpenRouteTick,
                    onCanGoBackChange: (canGoBack: boolean) => {
                      this.workbenchCanGoBack = canGoBack;
                    }
                  })
                }
                .width('100%')
                .height('100%')
                .visibility(this.activeTab === 2 ? Visibility.Visible : Visibility.None)
              }

              if (this.activeTab === 3) {
                SettingsView({
                  api: this.api,
                  store: this.store,
                  stream: this.stream,
                  colors: this.colors,
                  themeMode: this.themeMode,
                  onThemeModeChange: (mode: string) => {
                    this.handleThemeModeChange(mode);
                  },
                  onServerChange: (url: string) => {
                    this.handleServerChange(url);
                  },
                  onLogout: () => {
                    this.handleLogoutComplete();
                  }
                })
              }
            }
            .width('100%')
            .layoutWeight(1)

            if (this.keyboardHeightVp <= 0) {
              this.BottomNavBarBuilder()
            }
          }
          .width('100%')
          .height('100%')
          .padding({ bottom: this.animatedKbPaddingVp })
          .backgroundColor(this.colors.bg)
          .bindSheet(this.moreMenuVisible, this.MoreMenuSheetBuilder(), this.buildMoreMenuSheetOptions())

          SidebarDrawer({
            visible: this.drawerVisible,
            colors: this.colors,
            topInsetVp: this.topInsetVp,
            bottomInsetVp: this.bottomInsetVp,
            sessions: this.isRemoteSearchActive ? this.remoteSearchSessions : this.sessions,
            projects: this.projects,
            activeSessionId: this.activeSessionId,
            userDisplayName: this.userDisplayName,
            userEmail: this.userEmail,
            userCredits: this.userCredits,
            connectionState: this.connectionState,
            hasMoreSessions: this.isRemoteSearchActive ? false : this.hasMoreSessions,
            loadingMoreSessions: this.loadingMoreSessions,
            isRemoteSearchResult: this.isRemoteSearchActive,
            onClose: () => {
              this.drawerVisible = false;
            },
            onNewSession: () => {
              this.createNewSession();
            },
            onSelectSession: (session: SessionMeta) => {
              this.selectSession(session);
            },
            onSearchQuery: (query: string) => {
              this.handleSearchQuery(query);
            },
            onRenameSession: (session: SessionMeta, newTitle: string) => {
              this.handleRenameSession(session, newTitle);
            },
            onTogglePinSession: (session: SessionMeta) => {
              this.handleTogglePinSession(session);
            },
            onDeleteSession: (session: SessionMeta) => {
              this.handleDeleteSession(session);
            },
            onLoadMoreSessions: () => {
              this.handleLoadMoreSessions();
            },
            onOpenWorkbench: () => {
              this.openWorkbenchAt('/');
            },
            onOpenSettings: () => {
              this.activeTab = 3;
            }
          })
        }
        .width('100%')
        .height('100%')
        .gesture(
          PanGesture({ direction: PanDirection.Horizontal, distance: 12 })
            .onActionStart((event: GestureEvent) => {
              if (
                this.activeTab === 0 &&
                !this.drawerVisible &&
                !this.moreMenuVisible &&
                event.fingerList.length > 0 &&
                event.fingerList[0].localX < 44
              ) {
                this.edgeSwipeActive = true;
              } else {
                this.edgeSwipeActive = false;
              }
            })
            .onActionUpdate((event: GestureEvent) => {
              if (this.edgeSwipeActive && event.offsetX > 36) {
                this.edgeSwipeActive = false;
                triggerLightTap();
                this.drawerVisible = true;
              }
            })
            .onActionEnd((event: GestureEvent) => {
              if (this.edgeSwipeActive && event.offsetX > 28) {
                triggerLightTap();
                this.drawerVisible = true;
              }
              this.edgeSwipeActive = false;
            })
            .onActionCancel(() => {
              this.edgeSwipeActive = false;
            })
        )
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
