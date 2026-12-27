import { common } from '@kit.AbilityKit';
import { promptAction, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  ChatMessage,
  ChatProject,
  LiveUnitsResult,
  MediaAttachment,
  ModelInfo,
  modelSupportsDeepThinking,
  PendingDecision,
  PermissionRequestItem,
  SessionMeta,
  SessionPage,
  UserProfile
} from '../model/Models';
import { ClarvyStore, getSharedStore } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { ChatStreamController, getSharedStreamController, StreamListener } from '../net/ChatStreamController';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { setHapticsEnabled, triggerLightTap } from '../utils/Haptics';
import {
  cancelAllClarvyNotifications,
  cancelSessionNotifications,
  ensureNotificationPermission,
  publishBackgroundNotice
} from '../utils/LocalNotifier';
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
  @StorageProp('clarvy_in_background') @Watch('onInBackgroundChanged') inBackground: boolean = false;
  @StorageProp('clarvy_open_session_tick') @Watch('onOpenSessionTick') openSessionTick: number = 0;

  @State ready: boolean = false;
  @State loggedIn: boolean = false;
  @State themeMode: string = 'system';
  @State colors: ThemeColors = resolveThemeColors('system', false);
  @State animatedKbPaddingVp: number = 0;

  // Single main canvas (0: Chat) + fullscreen secondary pages (1: Reminders, 2: Explore, 3: Settings)
  @State page: number = 0;
  @State drawerVisible: boolean = false;

  @State userDisplayName: string = '从简用户';
  @State userEmail: string = '';

  @State sessions: SessionMeta[] = [];
  @State projects: ChatProject[] = [];
  @State hasMoreSessions: boolean = false;
  @State loadingMoreSessions: boolean = false;
  @State remoteSearchSessions: SessionMeta[] = [];
  @State isRemoteSearchActive: boolean = false;
  @State models: ModelInfo[] = [];
  @State activeSessionId: string = '';
  @State messages: ChatMessage[] = [];
  @State messageTick: number = 0;
  @State changedMsgId: string = '';
  @State streaming: boolean = false;
  @State turnStatus: string = '';
  @State turnDetail: string = '';
  @State selectedModelId: string = '';
  @State selectedEffort: string = '';
  @State modelPickerTick: number = 0;

  @State viewportWidthVp: number = 390;
  @State showDisconnectBanner: boolean = false;
  @State isEdgeDragging: boolean = false;
  @State edgeDragOffsetX: number = 0;

  @State pendingApprovalCount: number = 0;
  @State tasksRefreshTick: number = 0;
  @State tasksInitialTab: number = 0;
  @State workbenchRoute: string = '';
  @State workbenchTitle: string = '探索';
  @State workbenchReloadTick: number = 0;
  @State workbenchBackTick: number = 0;
  @State workbenchOpenRouteTick: number = 0;
  @State workbenchMounted: boolean = false;

  private store: ClarvyStore = getSharedStore();
  private api: ClarvyApiClient = getSharedApiClient();
  private stream: ChatStreamController = getSharedStreamController();
  private searchTimerId: number = -1;
  private disconnectBannerTimer: number = -1;
  private searchSeq: number = 0;
  private loadSessionSeq: number = 0;
  private sessionIdSeq: number = 1;
  private sessionsNextCursor: number = 0;
  private workbenchCanGoBack: boolean = false;
  private lastBackPressMs: number = 0;
  private edgeSwipeActive: boolean = false;
  private prevStreamingBySession: Map<string, boolean> = new Map<string, boolean>();

  aboutToAppear(): void {
    const preloadedMode: string | undefined = AppStorage.get<string>('clarvy_theme_mode');
    if (preloadedMode === 'light' || preloadedMode === 'dark' || preloadedMode === 'system') {
      this.themeMode = preloadedMode;
    }
    this.colors = resolveThemeColors(this.themeMode, this.systemDark);
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    this.bootstrapApp(context);
  }

  aboutToDisappear(): void {
    if (this.searchTimerId !== -1) {
      clearTimeout(this.searchTimerId);
      this.searchTimerId = -1;
    }
    this.clearDisconnectBannerTimer();
    this.stream.setListener(null);
    this.stream.disconnect();
  }

  private clearDisconnectBannerTimer(): void {
    if (this.disconnectBannerTimer !== -1) {
      clearTimeout(this.disconnectBannerTimer);
      this.disconnectBannerTimer = -1;
    }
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
    if (this.page === 2 && this.workbenchCanGoBack) {
      this.workbenchBackTick += 1;
      triggerLightTap();
      return true;
    }
    if (this.page !== 0) {
      if (this.page === 2 && !this.workbenchCanGoBack) {
        this.workbenchMounted = false;
      }
      this.page = 0;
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
      cancelAllClarvyNotifications();
      this.stream.onAppForeground();
      this.refreshPendingCountSilent();
      this.consumePendingOpenSession();
    }
  }

  onInBackgroundChanged(): void {
    if (this.inBackground) {
      this.store.flushScheduledMessages();
      if (this.loggedIn) {
        this.stream.onAppBackground();
      }
    }
  }

  onOpenSessionTick(): void {
    if (this.loggedIn && this.openSessionTick > 0) {
      this.consumePendingOpenSession();
    }
  }

  private consumePendingOpenSession(): void {
    const targetSid: string | undefined = AppStorage.get<string>('clarvy_open_session_id');
    if (targetSid === undefined || targetSid.trim().length === 0) {
      return;
    }
    const cleanSid: string = targetSid.trim();
    AppStorage.setOrCreate<string>('clarvy_open_session_id', '');
    cancelSessionNotifications(cleanSid);
    const existing: SessionMeta | null = this.findSessionById(cleanSid);
    if (existing !== null) {
      this.drawerVisible = false;
      this.selectSession(existing);
      return;
    }
    const stub: SessionMeta = new SessionMeta();
    stub.id = cleanSid;
    stub.agentId = 'main';
    stub.title = '对话';
    this.drawerVisible = false;
    this.selectSession(stub);
  }

  private syncSystemBarTheme(): void {
    const isDark: boolean = this.colors.dark;
    AppStorage.setOrCreate<string>('clarvy_theme_mode', this.themeMode);
    AppStorage.setOrCreate<boolean>('clarvy_effective_dark', isDark);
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
      ensureNotificationPermission(context);
      this.consumePendingOpenSession();
      this.syncWorkspaceData();
    } else {
      this.loggedIn = false;
      this.ready = true;
    }
  }

  private setupStreamListener(): void {
    const listener: StreamListener = {
      onConnectionStateChanged: (state: string, detail: string) => {
        if (state === 'READY') {
          this.clearDisconnectBannerTimer();
          this.showDisconnectBanner = false;
          if (!this.streaming && this.turnStatus !== 'compacting') {
            this.turnDetail = '';
          }
        } else if (state === 'COLD_START' && detail.length > 0) {
          this.turnDetail = detail;
        } else if (state === 'DISCONNECTED' || state === 'RECONNECTING' || state === 'ERROR') {
          if (this.disconnectBannerTimer === -1 && !this.showDisconnectBanner) {
            this.disconnectBannerTimer = setTimeout(() => {
              this.disconnectBannerTimer = -1;
              const liveState: string = this.stream.getState();
              if (liveState !== 'READY') {
                this.showDisconnectBanner = true;
              }
            }, 2500);
          }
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
        const wasStreaming: boolean = this.prevStreamingBySession.get(sessionId) === true;
        this.prevStreamingBySession.set(sessionId, isStreaming);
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
          if (wasStreaming && this.inBackground) {
            const meta: SessionMeta | null = this.findSessionById(sessionId);
            const titleText: string = meta !== null && meta.title.trim().length > 0
              ? '「' + meta.title.trim() + '」已生成新回复'
              : '你的对话已生成新回复，点击查看';
            publishBackgroundNotice('从简回复已完成', titleText, sessionId, 'reply');
          }
        }
      },
      onPermissionRequest: (sessionId: string, request: PermissionRequestItem) => {
        const noticeTitle: string = request.isAskUserQuestion ? '从简需要你的补充回答' : '收到新的操作确认请求';
        if (sessionId === this.activeSessionId) {
          this.changedMsgId = '';
          this.messageTick += 1;
          promptAction.showToast({
            message: noticeTitle,
            duration: 2000
          });
        }
        if (this.inBackground) {
          const meta: SessionMeta | null = this.findSessionById(sessionId);
          const body: string = meta !== null && meta.title.trim().length > 0
            ? '「' + meta.title.trim() + '」等待你确认'
            : '请打开从简查看并确认';
          publishBackgroundNotice(noticeTitle, body, sessionId, 'permission');
        }
        this.refreshPendingCountSilent();
      },
      onPermissionSettled: (sessionId: string, requestId: string, _behavior: string) => {
        if (sessionId === this.activeSessionId && requestId.length > 0) {
          this.changedMsgId = '';
          this.messageTick += 1;
        }
        this.refreshPendingCountSilent();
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
    this.registerSessionAgentIds(cachedSessions);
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
  }

  private refreshPendingCountSilent(): void {
    this.api.listPendingDecisions().then((res: ApiResult<PendingDecision[]>) => {
      if (res.ok && res.data !== null) {
        this.pendingApprovalCount = res.data.length;
      }
    }).catch(() => {});
  }

  private refreshProjectsSilent(): void {
    this.api.listProjects().then((res: ApiResult<ChatProject[]>) => {
      if (res.ok && res.data !== null) {
        this.projects = res.data;
      }
    }).catch(() => {});
  }

  private handleCreateProject(name: string): void {
    const trimmed: string = name.trim();
    if (trimmed.length === 0) {
      return;
    }
    this.api.createProject(trimmed, '').then((res: ApiResult<ChatProject>) => {
      if (res.ok && res.data !== null) {
        const next: ChatProject[] = this.projects.slice();
        next.unshift(res.data);
        this.projects = next;
        promptAction.showToast({ message: '已创建项目「' + trimmed + '」', duration: 1600 });
      } else {
        const errText: string = res.errorMessage.length > 0 ? res.errorMessage : '创建项目失败，请稍后重试';
        promptAction.showToast({ message: errText, duration: 2000 });
      }
    }).catch(() => {
      promptAction.showToast({ message: '创建项目失败，请检查网络', duration: 2000 });
    });
  }

  private syncWorkspaceData(): void {
    this.stream.connect();
    this.refreshProjectsSilent();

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
        const activeModel: ModelInfo | null = this.findModelById(this.selectedModelId);
        if (activeModel !== null && !modelSupportsDeepThinking(activeModel) && this.selectedEffort.length > 0) {
          this.selectedEffort = '';
          this.store.setSelectedEffort('');
        }
      }
    }).catch(() => {});

    this.api.listSessionsPage(60, 0).then((res: ApiResult<SessionPage>) => {
      if (res.ok && res.data !== null) {
        const page: SessionPage = res.data;
        this.sessions = page.sessions;
        this.registerSessionAgentIds(page.sessions);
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

    this.refreshPendingCountSilent();
  }

  private findSessionById(sessionId: string): SessionMeta | null {
    for (let i: number = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].id === sessionId) {
        return this.sessions[i];
      }
    }
    return null;
  }

  private getSessionAgentId(sessionId: string): string {
    const meta: SessionMeta | null = this.findSessionById(sessionId);
    if (meta !== null && meta.agentId.trim().length > 0) {
      return meta.agentId.trim();
    }
    for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
      if (this.remoteSearchSessions[i].id === sessionId && this.remoteSearchSessions[i].agentId.trim().length > 0) {
        return this.remoteSearchSessions[i].agentId.trim();
      }
    }
    return 'main';
  }

  private registerSessionAgentIds(list: SessionMeta[]): void {
    for (let i: number = 0; i < list.length; i++) {
      const s: SessionMeta = list[i];
      if (s.id.length > 0) {
        this.stream.setSessionAgentId(s.id, s.agentId);
      }
    }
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
    const now: number = Date.now();
    const tsPart: string = now.toString(36);
    const seq: number = ++this.sessionIdSeq;
    const mix: number = ((now & 0xfffff) ^ (seq * 2654435761)) >>> 0;
    const randPart: string = (mix % 1679615).toString(36);
    return 'hm-' + tsPart + '-' + randPart;
  }

  private createNewSession(): void {
    this.loadSessionSeq += 1;
    this.page = 0;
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
    this.stream.setSessionAgentId(newId, meta.agentId);
    this.stream.setActiveSession(newId, []);
    this.api.createSession(newId, title, this.selectedModelId, '', meta.agentId).catch(() => {});
    return newId;
  }

  private selectSession(session: SessionMeta): void {
    this.loadSessionSeq += 1;
    this.page = 0;
    this.activeSessionId = session.id;
    cancelSessionNotifications(session.id);
    this.store.setActiveSessionId(session.id);
    this.stream.setSessionAgentId(session.id, session.agentId);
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
    const agentId: string = this.getSessionAgentId(sid);
    this.stream.setSessionAgentId(sid, agentId);
    if (this.stream.getState() === 'DISCONNECTED') {
      this.stream.connect();
    }
    this.streaming = true;
    this.turnStatus = 'starting';
    this.stream.sendMessage(sid, text, this.selectedModelId, this.selectedEffort, media, agentId);
  }

  private handleRetryUserMessage(failedMsg: ChatMessage): void {
    if (this.activeSessionId.length === 0 || this.streaming) {
      return;
    }
    const agentId: string = this.getSessionAgentId(this.activeSessionId);
    this.stream.setSessionAgentId(this.activeSessionId, agentId);
    if (this.stream.getState() === 'DISCONNECTED') {
      this.stream.connect();
    }
    this.streaming = true;
    this.turnStatus = 'starting';
    this.stream.retryUserMessage(this.activeSessionId, failedMsg, this.selectedModelId, this.selectedEffort, agentId);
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

  private findModelById(modelId: string): ModelInfo | null {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === modelId) {
        return this.models[i];
      }
    }
    return null;
  }

  private handleSelectModel(modelId: string, effort: string): void {
    const targetModel: ModelInfo | null = this.findModelById(modelId);
    const effectiveEffort: string = modelSupportsDeepThinking(targetModel) ? effort : '';
    this.selectedModelId = modelId;
    this.selectedEffort = effectiveEffort;
    this.store.setSelectedModelId(modelId);
    this.store.setSelectedEffort(effectiveEffort);
    if (this.activeSessionId.length > 0 && modelId.length > 0 && this.findSessionById(this.activeSessionId) !== null) {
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
    this.registerSessionAgentIds(incoming);
  }

  private handleRenameSession(session: SessionMeta, newTitle: string): void {
    const prevTitle: string = session.title;
    const prevUpdatedAt: number = session.updatedAt;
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
    this.api.patchSession(session.id, newTitle, null, null, null).then((res: ApiResult<boolean>) => {
      if (!res.ok) {
        const rolled: SessionMeta[] = [];
        for (let i: number = 0; i < this.sessions.length; i++) {
          const item: SessionMeta = this.sessions[i];
          if (item.id === session.id) {
            item.title = prevTitle;
            item.updatedAt = prevUpdatedAt;
          }
          rolled.push(item);
        }
        this.sessions = rolled;
        if (this.isRemoteSearchActive) {
          const rolledSearch: SessionMeta[] = [];
          for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
            const sItem: SessionMeta = this.remoteSearchSessions[i];
            if (sItem.id === session.id) {
              sItem.title = prevTitle;
              sItem.updatedAt = prevUpdatedAt;
            }
            rolledSearch.push(sItem);
          }
          this.remoteSearchSessions = rolledSearch;
        }
        this.store.saveCachedSessions(rolled);
        const msg: string = res.errorMessage.length > 0 ? res.errorMessage : '重命名失败，请稍后重试';
        promptAction.showToast({ message: msg, duration: 2000 });
      }
    }).catch(() => {});
  }

  private handleTogglePinSession(session: SessionMeta): void {
    const prevPinned: boolean = session.pinned;
    const targetPinned: boolean = !prevPinned;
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
    this.api.patchSession(session.id, null, null, targetPinned, null).then((res: ApiResult<boolean>) => {
      if (!res.ok) {
        const rolled: SessionMeta[] = [];
        for (let i: number = 0; i < this.sessions.length; i++) {
          const item: SessionMeta = this.sessions[i];
          if (item.id === session.id) {
            item.pinned = prevPinned;
          }
          rolled.push(item);
        }
        this.sessions = rolled;
        if (this.isRemoteSearchActive) {
          const rolledSearch: SessionMeta[] = [];
          for (let i: number = 0; i < this.remoteSearchSessions.length; i++) {
            const sItem: SessionMeta = this.remoteSearchSessions[i];
            if (sItem.id === session.id) {
              sItem.pinned = prevPinned;
            }
            rolledSearch.push(sItem);
          }
          this.remoteSearchSessions = rolledSearch;
        }
        this.store.saveCachedSessions(rolled);
        const msg: string = res.errorMessage.length > 0 ? res.errorMessage : '更新置顶状态失败，请稍后重试';
        promptAction.showToast({ message: msg, duration: 2000 });
      }
    }).catch(() => {});
  }

  private handleDeleteSession(session: SessionMeta): void {
    const prevSessions: SessionMeta[] = this.sessions.slice();
    const prevSearchSessions: SessionMeta[] = this.remoteSearchSessions.slice();
    const wasActive: boolean = this.activeSessionId === session.id;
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
    if (wasActive) {
      if (next.length > 0) {
        this.selectSession(next[0]);
      } else {
        this.createNewSession();
      }
    }
    this.api.deleteSession(session.id).then((res: ApiResult<boolean>) => {
      if (res.ok) {
        this.store.deleteCachedMessages(session.id).catch(() => {});
        this.stream.removeSessionCache(session.id);
        cancelSessionNotifications(session.id);
        promptAction.showToast({ message: '对话已删除', duration: 1500 });
      } else {
        this.sessions = prevSessions;
        if (this.isRemoteSearchActive) {
          this.remoteSearchSessions = prevSearchSessions;
        }
        this.store.saveCachedSessions(prevSessions);
        if (wasActive) {
          this.selectSession(session);
        }
        const msg: string = res.errorMessage.length > 0 ? res.errorMessage : '删除对话失败，请稍后重试';
        promptAction.showToast({ message: msg, duration: 2000 });
      }
    }).catch(() => {});
  }

  private handleLoginSuccess(user: UserProfile, baseUrl: string): void {
    this.applyUserProfile(user);
    this.store.setBaseUrl(baseUrl);
    this.store.saveUser(user);
    this.loggedIn = true;
    this.page = 0;
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      ensureNotificationPermission(ctx);
    } catch (_err) {
      // Ignore context lookup errors
    }
    this.syncWorkspaceData();
  }

  private handleAuthExpired(reason: string): void {
    this.loadSessionSeq += 1;
    this.stream.disconnect();
    clearAssistantParseCache();
    this.loggedIn = false;
    this.drawerVisible = false;
    this.workbenchCanGoBack = false;
    this.workbenchMounted = false;
    this.workbenchOpenRouteTick = 0;
    this.workbenchRoute = '';
    this.workbenchTitle = '探索';
    this.sessions = [];
    this.hasMoreSessions = false;
    this.loadingMoreSessions = false;
    this.sessionsNextCursor = 0;
    this.remoteSearchSessions = [];
    this.isRemoteSearchActive = false;
    this.messages = [];
    this.activeSessionId = '';
    this.changedMsgId = '';
    this.streaming = false;
    this.pendingApprovalCount = 0;
    this.page = 0;
    const msg: string = reason.length > 0 ? reason : '登录状态已失效，请重新登录';
    promptAction.showToast({ message: msg, duration: 2400 });
  }

  private handleThemeModeChange(newMode: string): void {
    this.themeMode = newMode;
    this.colors = resolveThemeColors(newMode, this.systemDark);
    this.syncSystemBarTheme();
    this.store.setThemeMode(newMode);
  }

  private handleServerChange(newBaseUrl: string): void {
    this.loadSessionSeq += 1;
    this.searchSeq += 1;
    if (this.searchTimerId !== -1) {
      clearTimeout(this.searchTimerId);
      this.searchTimerId = -1;
    }
    this.clearDisconnectBannerTimer();
    this.showDisconnectBanner = false;
    this.api.abortAllRequests();
    this.stream.resetAll();
    clearAssistantParseCache();
    this.prevStreamingBySession.clear();
    this.sessions = [];
    this.projects = [];
    this.models = [];
    this.hasMoreSessions = false;
    this.loadingMoreSessions = false;
    this.sessionsNextCursor = 0;
    this.remoteSearchSessions = [];
    this.isRemoteSearchActive = false;
    this.messages = [];
    this.activeSessionId = '';
    this.changedMsgId = '';
    this.messageTick += 1;
    this.streaming = false;
    this.turnStatus = '';
    this.turnDetail = '';
    this.pendingApprovalCount = 0;
    this.applyServerChangeAsync(newBaseUrl);
  }

  private async applyServerChangeAsync(newBaseUrl: string): Promise<void> {
    try {
      await this.store.clearCaches();
      await this.store.setActiveSessionId('');
      await this.store.setBaseUrl(newBaseUrl);
    } catch (_err) {
      // Proceed with reconnect even if local cache cleanup had a partial failure
    }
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
    this.workbenchCanGoBack = false;
    this.workbenchMounted = false;
    this.workbenchOpenRouteTick = 0;
    this.workbenchRoute = '';
    this.workbenchTitle = '探索';
    this.sessions = [];
    this.hasMoreSessions = false;
    this.loadingMoreSessions = false;
    this.sessionsNextCursor = 0;
    this.remoteSearchSessions = [];
    this.isRemoteSearchActive = false;
    this.messages = [];
    this.activeSessionId = '';
    this.changedMsgId = '';
    this.streaming = false;
    this.pendingApprovalCount = 0;
    this.page = 0;
    this.loggedIn = false;
  }

  private openRemindersPage(initialTab: number): void {
    this.tasksInitialTab = initialTab;
    this.tasksRefreshTick += 1;
    this.page = 1;
  }

  private openExploreHome(): void {
    this.workbenchRoute = '';
    this.workbenchTitle = '探索';
    this.workbenchMounted = true;
    this.page = 2;
    this.workbenchOpenRouteTick += 1;
  }

  private openExploreRoute(path: string, title: string): void {
    this.workbenchRoute = path.length > 0 ? path : '/';
    this.workbenchTitle = title.length > 0 ? title : '探索';
    this.workbenchMounted = true;
    this.page = 2;
    this.workbenchOpenRouteTick += 1;
  }

  private openSettingsPage(): void {
    this.page = 3;
  }

  private getChatHeaderTitle(): string {
    const current: SessionMeta | null = this.findSessionById(this.activeSessionId);
    if (current !== null && current.title.trim().length > 0) {
      return current.title.trim();
    }
    return '从简';
  }

  private getCompactModelName(): string {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.selectedModelId) {
        const name: string = this.models[i].displayName.trim().length > 0
          ? this.models[i].displayName.trim()
          : '智能模型';
        return name.length > 18 ? name.substring(0, 18) + '…' : name;
      }
    }
    if (this.models.length > 0 && this.models[0].displayName.trim().length > 0) {
      const first: string = this.models[0].displayName.trim();
      return first.length > 18 ? first.substring(0, 18) + '…' : first;
    }
    return '智能模型';
  }

  private hasRunningSessionIndicator(): boolean {
    if (this.streaming) {
      return true;
    }
    for (let i: number = 0; i < this.sessions.length; i++) {
      if (this.sessions[i].runState === 'running') {
        return true;
      }
    }
    return false;
  }

  @Builder
  ChatTopBarBuilder() {
    Column() {
      Row({ space: 6 }) {
        // Left: Drawer Menu Icon (blue dot ONLY for running sessions, NEVER pending approvals)
        Stack({ alignContent: Alignment.Center }) {
          Image($r('app.media.ic_nav_menu'))
            .width(22)
            .height(22)
            .fillColor(this.colors.fg)

          if (this.hasRunningSessionIndicator()) {
            Circle()
              .width(6.5)
              .height(6.5)
              .fill(this.colors.accent)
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

        // Center: Session Title + Micro Model Selector (sole model entry in entire app)
        Column({ space: 1 }) {
          Text(this.getChatHeaderTitle())
            .fontSize(15.5)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })

          Row({ space: 3 }) {
            Text(this.getCompactModelName())
              .fontSize(11.5)
              .fontColor(this.colors.faint)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Image($r('app.media.ic_nav_chevron_down'))
              .width(12)
              .height(12)
              .fillColor(this.colors.faint)
          }
          .alignItems(VerticalAlign.Center)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .onClick(() => {
          this.modelPickerTick += 1;
        })

        // Right: New Chat Icon Button
        Stack({ alignContent: Alignment.Center }) {
          Image($r('app.media.ic_nav_new_chat'))
            .width(21)
            .height(21)
            .fillColor(this.colors.fg)
        }
        .width(44)
        .height(44)
        .borderRadius(10)
        .onClick(() => {
          triggerLightTap();
          this.createNewSession();
        })
      }
      .width('100%')
      .height(52)
      .padding({ left: 6, right: 6 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.topInsetVp })
    .backgroundColor(this.colors.surface)
    .border({ width: { bottom: 0.5 }, color: this.colors.border })
  }

  @Builder
  DisconnectBannerBuilder() {
    if (this.showDisconnectBanner) {
      Row({ space: 8 }) {
        Circle()
          .width(7)
          .height(7)
          .fill(this.colors.warning)
        Text('连接已断开 · 点击立即重连')
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.warning)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        Text('重连')
          .fontSize(12)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.warning)
          .padding({ left: 9, right: 9, top: 3, bottom: 3 })
          .borderRadius(999)
          .backgroundColor(this.colors.surface)
          .border({ width: 0.5, color: this.colors.statusBannerWarnBorder })
      }
      .width('100%')
      .padding({ left: 16, right: 14, top: 8, bottom: 8 })
      .backgroundColor(this.colors.statusBannerWarnBg)
      .border({ width: { bottom: 0.5 }, color: this.colors.statusBannerWarnBorder })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        triggerLightTap();
        this.showDisconnectBanner = false;
        this.stream.reconnectNow();
        promptAction.showToast({ message: '正在重新连接…', duration: 1500 });
      })
    }
  }

  @Builder
  PendingBannerBuilder() {
    if (this.pendingApprovalCount > 0) {
      Row({ space: 8 }) {
        Image($r('app.media.ic_nav_bell'))
          .width(15)
          .height(15)
          .fillColor(this.colors.warning)
        Text('有 ' + this.pendingApprovalCount.toString() + ' 项操作等你确认 · 去查看 →')
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.warning)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
      }
      .width('100%')
      .height(38)
      .padding({ left: 16, right: 16 })
      .backgroundColor(this.colors.warningSoft)
      .border({ width: { bottom: 0.5 }, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        triggerLightTap();
        this.openRemindersPage(0);
      })
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      if (!this.ready) {
        Column({ space: 12 }) {
          Image($r('app.media.ic_brand_mark'))
            .width(56)
            .height(56)
            .borderRadius(15)
            .objectFit(ImageFit.Contain)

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
          // Page 0: Main Chat Canvas (kept alive with Visibility)
          Column({ space: 0 }) {
            this.ChatTopBarBuilder()
            this.DisconnectBannerBuilder()
            this.PendingBannerBuilder()

            Column() {
              ChatView({
                api: this.api,
                colors: this.colors,
                activeSessionId: this.activeSessionId,
                topInsetVp: this.topInsetVp,
                bottomInsetVp: this.keyboardHeightVp > 0 ? 0 : this.bottomInsetVp,
                viewportWidthVp: this.viewportWidthVp,
                messages: this.messages,
                messageTick: this.messageTick,
                changedMsgId: this.changedMsgId,
                streaming: this.streaming,
                turnStatus: this.turnStatus,
                turnDetail: this.turnDetail,
                models: this.models,
                selectedModelId: this.selectedModelId,
                selectedEffort: this.selectedEffort,
                modelPickerTick: this.modelPickerTick,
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
                onOpenExploreRoute: (path: string, title: string) => {
                  this.openExploreRoute(path, title);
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
            .layoutWeight(1)
          }
          .width('100%')
          .height('100%')
          .padding({ bottom: this.animatedKbPaddingVp })
          .backgroundColor(this.colors.bg)
          .visibility(this.page === 0 ? Visibility.Visible : Visibility.None)

          // Page 1: Fullscreen Reminders & Pending Decisions
          if (this.page === 1) {
            TasksView({
              api: this.api,
              colors: this.colors,
              topInsetVp: this.topInsetVp,
              bottomInsetVp: this.bottomInsetVp,
              refreshTick: this.tasksRefreshTick,
              initialTab: this.tasksInitialTab,
              onBack: () => {
                this.page = 0;
              },
              onPendingCountChange: (count: number) => {
                this.pendingApprovalCount = count;
              }
            })
          }

          // Page 2: Fullscreen Explore (kept alive with Visibility so WebView survives back-to-chat)
          if (this.workbenchMounted || this.page === 2) {
            Column() {
              WorkbenchView({
                api: this.api,
                colors: this.colors,
                topInsetVp: this.topInsetVp,
                bottomInsetVp: this.bottomInsetVp,
                targetRoute: this.workbenchRoute,
                targetTitle: this.workbenchTitle,
                openRouteTick: this.workbenchOpenRouteTick,
                reloadTick: this.workbenchReloadTick,
                backTick: this.workbenchBackTick,
                onBack: () => {
                  this.page = 0;
                  if (!this.workbenchCanGoBack) {
                    this.workbenchMounted = false;
                  }
                },
                onCanGoBackChange: (canGoBack: boolean) => {
                  this.workbenchCanGoBack = canGoBack;
                }
              })
            }
            .width('100%')
            .height('100%')
            .visibility(this.page === 2 ? Visibility.Visible : Visibility.None)
          }

          // Page 3: Fullscreen Settings
          if (this.page === 3) {
            SettingsView({
              api: this.api,
              store: this.store,
              stream: this.stream,
              colors: this.colors,
              topInsetVp: this.topInsetVp,
              bottomInsetVp: this.bottomInsetVp,
              themeMode: this.themeMode,
              onBack: () => {
                this.page = 0;
              },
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

          // Left Interactive Slide-Out Drawer
          SidebarDrawer({
            visible: this.drawerVisible,
            externalDragging: this.isEdgeDragging,
            externalDragOffsetX: this.edgeDragOffsetX,
            colors: this.colors,
            topInsetVp: this.topInsetVp,
            bottomInsetVp: this.bottomInsetVp,
            sessions: this.isRemoteSearchActive ? this.remoteSearchSessions : this.sessions,
            projects: this.projects,
            activeSessionId: this.activeSessionId,
            pendingCount: this.pendingApprovalCount,
            userDisplayName: this.userDisplayName,
            userEmail: this.userEmail,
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
            onOpenReminders: () => {
              this.openRemindersPage(0);
            },
            onOpenExplore: () => {
              this.openExploreHome();
            },
            onOpenSites: () => {
              this.openExploreRoute('/sites', '站点');
            },
            onOpenSettings: () => {
              this.openSettingsPage();
            },
            onCreateProject: (name: string) => {
              this.handleCreateProject(name);
            },
            onRefreshProjects: () => {
              this.refreshProjectsSilent();
            }
          })
        }
        .width('100%')
        .height('100%')
        .gesture(
          PanGesture({ direction: PanDirection.Horizontal, distance: 6 })
            .onActionStart((event: GestureEvent) => {
              if (
                this.page === 0 &&
                !this.drawerVisible &&
                event.fingerList.length > 0 &&
                event.fingerList[0].localX <= 24
              ) {
                this.edgeSwipeActive = true;
                this.isEdgeDragging = true;
                this.edgeDragOffsetX = 0;
              } else {
                this.edgeSwipeActive = false;
                this.isEdgeDragging = false;
                this.edgeDragOffsetX = 0;
              }
            })
            .onActionUpdate((event: GestureEvent) => {
              if (!this.edgeSwipeActive) {
                return;
              }
              let dx: number = event.offsetX;
              if (dx < 0) {
                dx = 0;
              }
              if (dx > 304) {
                dx = 304;
              }
              this.edgeDragOffsetX = dx;
            })
            .onActionEnd((event: GestureEvent) => {
              if (this.edgeSwipeActive) {
                const shouldOpen: boolean = this.edgeDragOffsetX > 96 || (event.velocityX > 300 && this.edgeDragOffsetX > 20);
                this.edgeSwipeActive = false;
                this.isEdgeDragging = false;
                this.edgeDragOffsetX = 0;
                if (shouldOpen) {
                  triggerLightTap();
                  this.drawerVisible = true;
                }
              }
            })
            .onActionCancel(() => {
              this.edgeSwipeActive = false;
              this.isEdgeDragging = false;
              this.edgeDragOffsetX = 0;
            })
        )
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
    .onAreaChange((_oldArea: Area, newArea: Area) => {
      if (typeof newArea.width === 'number') {
        const nextWidth: number = newArea.width;
        if (nextWidth > 0 && Math.abs(nextWidth - this.viewportWidthVp) > 1) {
          this.viewportWidthVp = nextWidth;
        }
      }
    })
  }
}
