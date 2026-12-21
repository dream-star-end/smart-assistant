import { webview } from '@kit.ArkWeb';
import { promptAction } from '@kit.ArkUI';
import { common, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { WebSessionCookies } from '../model/Models';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { ClarvyStore } from '../storage/ClarvyStore';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class SceneCardItem {
  id: string = '';
  glyph: string = '';
  title: string = '';
  desc: string = '';
  route: string = '';

  constructor(id: string, glyph: string, title: string, desc: string, route: string) {
    this.id = id;
    this.glyph = glyph;
    this.title = title;
    this.desc = desc;
    this.route = route;
  }
}

class SceneCardPair {
  id: string = '';
  left: SceneCardItem;
  right: SceneCardItem;

  constructor(id: string, left: SceneCardItem, right: SceneCardItem) {
    this.id = id;
    this.left = left;
    this.right = right;
  }
}

@Component
export struct WorkbenchView {
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop @Watch('onTargetRouteChange') targetRoute: string = '/studio';
  @Prop @Watch('onReloadTickChange') reloadTick: number = 0;
  @Prop @Watch('onBackTickChange') backTick: number = 0;
  @Prop @Watch('onOpenRouteTickChange') openRouteTick: number = 0;
  onCanGoBackChange: (canGoBack: boolean) => void = () => {};

  @State inWebMode: boolean = false;
  @State activeRoute: string = '/studio';
  @State currentUrl: string = '';
  @State pageTitle: string = '工作台';
  @State loadProgress: number = 0;
  @State isLoading: boolean = false;
  @State isPreparingSession: boolean = false;
  @State webMounted: boolean = false;
  @State hasError: boolean = false;
  @State errorCode: number = 0;
  @State errorDetail: string = '';
  @State showTechDetails: boolean = false;
  @State sessionBridgeWarning: string = '';

  private webController: webview.WebviewController = new webview.WebviewController();
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private cookieInjectedBaseUrl: string = '';
  private requestSeq: number = 0;
  private lastOpenRouteAt: number = 0;
  private lastOpenRouteValue: string = '';
  private externalPromptingUrl: string = '';

  private readonly sceneCards: SceneCardItem[] = [
    new SceneCardItem('studio', '✦', '媒体工坊', '生成海报、配图与创意视觉内容', '/studio'),
    new SceneCardItem('sites', '◈', '站点托管', '一键发布与管理你的专属网页', '/sites'),
    new SceneCardItem('board', '▤', '任务看板', '按阶段追踪项目进度与协作事项', '/board'),
    new SceneCardItem('experts', '❖', '专家技能', '挑选各领域专家协助处理工作', '/experts'),
    new SceneCardItem('automations', '⟳', '自动化流程', '编排定时与条件触发的自动流程', '/automations'),
    new SceneCardItem('home', '⊞', '完整工作台', '进入桌面级完整协作空间', '/')
  ];

  private readonly scenePairs: SceneCardPair[] = [
    new SceneCardPair(
      'row_0',
      new SceneCardItem('studio', '✦', '媒体工坊', '生成海报、配图与创意视觉内容', '/studio'),
      new SceneCardItem('sites', '◈', '站点托管', '一键发布与管理你的专属网页', '/sites')
    ),
    new SceneCardPair(
      'row_1',
      new SceneCardItem('board', '▤', '任务看板', '按阶段追踪项目进度与协作事项', '/board'),
      new SceneCardItem('experts', '❖', '专家技能', '挑选各领域专家协助处理工作', '/experts')
    ),
    new SceneCardPair(
      'row_2',
      new SceneCardItem('automations', '⟳', '自动化流程', '编排定时与条件触发的自动流程', '/automations'),
      new SceneCardItem('home', '⊞', '完整工作台', '进入桌面级完整协作空间', '/')
    )
  ];

  aboutToAppear(): void {
    this.webMounted = false;
    this.hasError = false;
    this.showTechDetails = false;
    this.sessionBridgeWarning = '';
    if (this.openRouteTick > 0 && this.targetRoute.length > 0) {
      this.inWebMode = true;
      this.openSceneRoute(this.targetRoute);
    } else {
      this.inWebMode = false;
      this.onCanGoBackChange(false);
    }
  }

  aboutToDisappear(): void {
    this.onCanGoBackChange(false);
  }

  onTargetRouteChange(): void {
    const nextRoute: string = this.normalizeRoute(this.targetRoute);
    this.openSceneRoute(nextRoute);
  }

  onOpenRouteTickChange(): void {
    if (this.openRouteTick > 0 && this.targetRoute.length > 0) {
      const nextRoute: string = this.normalizeRoute(this.targetRoute);
      this.openSceneRoute(nextRoute);
    }
  }

  onReloadTickChange(): void {
    this.cookieInjectedBaseUrl = '';
    if (this.inWebMode) {
      this.prepareAndLoad(this.activeRoute, true);
    }
  }

  onBackTickChange(): void {
    if (!this.inWebMode) {
      this.onCanGoBackChange(false);
      return;
    }
    if (this.webMounted) {
      let canStepBack: boolean = false;
      try {
        canStepBack = this.webController.accessBackward();
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        canStepBack = e.code === 0 ? false : false;
      }
      if (canStepBack) {
        try {
          this.hasError = false;
          this.showTechDetails = false;
          this.webController.backward();
          this.onCanGoBackChange(true);
          return;
        } catch (backErr) {
          const be: BusinessError = backErr as BusinessError;
          if (be.message !== undefined && be.message.length > 0) {
            this.errorDetail = be.message;
          }
        }
      }
    }
    this.exitWebToHome();
  }

  private openSceneCard(item: SceneCardItem): void {
    triggerLightTap();
    this.openSceneRoute(item.route);
  }

  private openSceneRoute(route: string): void {
    const normalized: string = this.normalizeRoute(route);
    const now: number = Date.now();
    if (this.inWebMode && this.lastOpenRouteValue === normalized && (now - this.lastOpenRouteAt) < 120) {
      return;
    }
    this.lastOpenRouteAt = now;
    this.lastOpenRouteValue = normalized;
    if (!this.webMounted) {
      this.webController = new webview.WebviewController();
    }
    this.inWebMode = true;
    this.showTechDetails = false;
    this.onCanGoBackChange(true);
    this.prepareAndLoad(normalized, false);
  }

  private exitWebToHome(): void {
    this.requestSeq += 1;
    this.lastOpenRouteAt = 0;
    this.lastOpenRouteValue = '';
    this.inWebMode = false;
    this.webMounted = false;
    this.isLoading = false;
    this.isPreparingSession = false;
    this.hasError = false;
    this.showTechDetails = false;
    this.sessionBridgeWarning = '';
    this.loadProgress = 0;
    this.webController = new webview.WebviewController();
    this.onCanGoBackChange(false);
  }

  private getEffectiveBaseUrl(): string {
    const base: string = this.api.normalizeOrigin(this.api.getBaseUrl());
    return base.length > 0 ? base : 'https://38.55.252.217';
  }

  private normalizeRoute(raw: string): string {
    const trimmed: string = raw.trim();
    if (trimmed.length === 0) {
      return '/studio';
    }
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      return trimmed;
    }
    if (trimmed.startsWith('/')) {
      return trimmed;
    }
    return '/' + trimmed;
  }

  private buildFullUrl(route: string): string {
    if (route.startsWith('http://') || route.startsWith('https://')) {
      return route;
    }
    const origin: string = this.getEffectiveBaseUrl();
    if (route === '/') {
      return origin + '/';
    }
    return origin + route;
  }

  private getRouteDisplayName(route: string): string {
    for (let i: number = 0; i < this.sceneCards.length; i++) {
      if (this.sceneCards[i].route === route) {
        return this.sceneCards[i].title;
      }
    }
    return '工作台';
  }

  private async prepareAndLoad(route: string, forceSessionBridge: boolean): Promise<void> {
    this.requestSeq += 1;
    const seq: number = this.requestSeq;
    const normalized: string = this.normalizeRoute(route);
    this.activeRoute = normalized;
    this.pageTitle = this.getRouteDisplayName(normalized);
    this.hasError = false;
    this.showTechDetails = false;
    this.errorCode = 0;
    this.errorDetail = '';
    this.isLoading = true;
    this.loadProgress = 12;

    const effectiveBase: string = this.getEffectiveBaseUrl();
    const needBridge: boolean = forceSessionBridge || this.cookieInjectedBaseUrl !== effectiveBase;

    if (needBridge) {
      this.isPreparingSession = !this.webMounted;
      const bridgeResult: string = await this.injectWebSessionCookies(effectiveBase);
      if (seq !== this.requestSeq || !this.inWebMode) {
        return;
      }
      this.sessionBridgeWarning = bridgeResult;
    }

    if (seq !== this.requestSeq || !this.inWebMode) {
      return;
    }

    const fullUrl: string = this.buildFullUrl(normalized);
    this.currentUrl = fullUrl;
    this.isPreparingSession = false;

    if (this.webMounted) {
      try {
        this.webController.loadUrl(fullUrl);
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        this.hasError = true;
        this.isLoading = false;
        this.errorCode = e.code !== undefined ? e.code : -1;
        this.errorDetail = e.message !== undefined && e.message.length > 0 ? e.message : '页面加载失败';
      }
    } else {
      this.webMounted = true;
    }
  }

  private async injectWebSessionCookies(baseUrl: string): Promise<string> {
    try {
      const res: ApiResult<WebSessionCookies> = await this.api.createWebSession();
      if (res.ok && res.data !== null && res.data.setCookies.length > 0) {
        let injectedCount: number = 0;
        const cookies: string[] = res.data.setCookies;
        for (let i: number = 0; i < cookies.length; i++) {
          const cookieStr: string = cookies[i];
          if (cookieStr.length > 0) {
            try {
              webview.WebCookieManager.configCookieSync(baseUrl, cookieStr);
              injectedCount += 1;
            } catch (cookieErr) {
              const ce: BusinessError = cookieErr as BusinessError;
              if (ce.message !== undefined && ce.message.length > 0) {
                // Continue injecting remaining cookies
              }
            }
          }
        }
        if (injectedCount > 0) {
          try {
            await webview.WebCookieManager.saveCookieAsync();
          } catch (saveErr) {
            const se: BusinessError = saveErr as BusinessError;
            if (se.message !== undefined && se.message.length > 0) {
              // Cookie flush fallback: cookies are already set in memory
            }
          }
          this.cookieInjectedBaseUrl = baseUrl;
          return '';
        }
        return '免登凭证写入未完成，若页面提示登录可点右侧重试';
      }
      return '免登状态同步失败，若页面提示登录可点右侧重试';
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        return '免登同步暂时不可用，若页面提示登录可点右侧重试';
      }
      return '免登同步暂时不可用，若页面提示登录可点右侧重试';
    }
  }

  private showToastSafe(message: string, durationMs: number): void {
    try {
      const opts: promptAction.ShowToastOptions = {
        message: message,
        duration: durationMs
      };
      promptAction.showToast(opts);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Ignore toast errors
      }
    }
  }

  private extractScheme(rawUrl: string): string {
    const trimmed: string = rawUrl.trim();
    const colonIdx: number = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      return '';
    }
    const candidate: string = trimmed.substring(0, colonIdx).toLowerCase();
    for (let i: number = 0; i < candidate.length; i++) {
      const ch: number = candidate.charCodeAt(i);
      const isAlpha: boolean = ch >= 97 && ch <= 122;
      const isDigit: boolean = ch >= 48 && ch <= 57;
      const isSym: boolean = ch === 43 || ch === 45 || ch === 46;
      if (i === 0 && !isAlpha) {
        return '';
      }
      if (!isAlpha && !isDigit && !isSym) {
        return '';
      }
    }
    return candidate;
  }

  private isDangerousScheme(rawUrl: string): boolean {
    const scheme: string = this.extractScheme(rawUrl);
    if (scheme === 'file' || scheme === 'javascript' || scheme === 'vbscript' || scheme === 'data' || scheme === 'content') {
      return true;
    }
    return false;
  }

  private isHttpOrHttps(rawUrl: string): boolean {
    const lower: string = rawUrl.trim().toLowerCase();
    return lower.startsWith('http://') || lower.startsWith('https://');
  }

  private extractNormalizedHost(rawUrl: string): string {
    const trimmed: string = rawUrl.trim();
    const lower: string = trimmed.toLowerCase();
    let scheme: string = '';
    if (lower.startsWith('https://')) {
      scheme = 'https';
    } else if (lower.startsWith('http://')) {
      scheme = 'http';
    } else {
      return '';
    }
    const rest: string = trimmed.substring(scheme.length + 3);
    if (rest.length === 0) {
      return '';
    }
    let endIdx: number = rest.length;
    for (let i: number = 0; i < rest.length; i++) {
      const ch: string = rest.charAt(i);
      if (ch === '\\') {
        return '';
      }
      if (ch === '/' || ch === '?' || ch === '#') {
        endIdx = i;
        break;
      }
    }
    let authority: string = rest.substring(0, endIdx);
    const atIdx: number = authority.lastIndexOf('@');
    if (atIdx >= 0) {
      authority = authority.substring(atIdx + 1);
    }
    authority = authority.toLowerCase().trim();
    if (authority.length === 0) {
      return '';
    }
    if (scheme === 'https' && authority.endsWith(':443')) {
      authority = authority.substring(0, authority.length - 4);
    } else if (scheme === 'http' && authority.endsWith(':80')) {
      authority = authority.substring(0, authority.length - 3);
    }
    return authority;
  }

  private isSameOriginUrl(rawUrl: string): boolean {
    if (!this.isHttpOrHttps(rawUrl)) {
      return false;
    }
    const baseOrigin: string = this.getEffectiveBaseUrl();
    const targetHost: string = this.extractNormalizedHost(rawUrl);
    const baseHost: string = this.extractNormalizedHost(baseOrigin);
    if (targetHost.length === 0 || baseHost.length === 0 || targetHost !== baseHost) {
      return false;
    }
    const targetScheme: string = this.extractScheme(rawUrl);
    const baseScheme: string = this.extractScheme(baseOrigin);
    if (targetScheme === baseScheme) {
      return true;
    }
    if (baseScheme === 'http' && targetScheme === 'https') {
      return true;
    }
    return false;
  }

  private isSafeSameOriginBlob(rawUrl: string): boolean {
    const trimmed: string = rawUrl.trim();
    const lower: string = trimmed.toLowerCase();
    if (!lower.startsWith('blob:')) {
      return false;
    }
    const innerUrl: string = trimmed.substring(5);
    return this.isSameOriginUrl(innerUrl);
  }

  private handleLoadIntercept(event: OnLoadInterceptEvent): boolean {
    if (event === undefined || event === null || event.data === undefined || event.data === null) {
      return false;
    }
    const rawUrl: string = event.data.getRequestUrl();
    if (rawUrl === undefined || rawUrl === null) {
      return false;
    }
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0 || trimmed === 'about:blank') {
      return false;
    }
    if (this.isSafeSameOriginBlob(trimmed)) {
      return false;
    }
    if (this.isDangerousScheme(trimmed)) {
      if (event.data.isMainFrame() && event.data.isRequestGesture()) {
        this.showToastSafe('已拦截不安全的链接协议', 2000);
      }
      return true;
    }
    if (this.isHttpOrHttps(trimmed)) {
      if (this.isSameOriginUrl(trimmed)) {
        return false;
      }
      if (event.data.isMainFrame()) {
        this.confirmAndOpenExternalUrl(trimmed);
      }
      return true;
    }
    if (event.data.isMainFrame() && event.data.isRequestGesture()) {
      this.showToastSafe('已拦截不受支持的链接协议', 2000);
    }
    return true;
  }

  private handleWindowNew(event: OnWindowNewEvent): void {
    if (event === undefined || event === null) {
      return;
    }
    if (event.handler !== undefined && event.handler !== null) {
      try {
        event.handler.setWebController(null);
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore controller release errors
        }
      }
    }
    const targetUrl: string = event.targetUrl !== undefined && event.targetUrl !== null
      ? event.targetUrl.trim()
      : '';
    if (targetUrl.length === 0 || targetUrl === 'about:blank') {
      return;
    }
    if (this.isDangerousScheme(targetUrl)) {
      this.showToastSafe('已拦截不安全的链接协议', 2000);
      return;
    }
    if (this.isHttpOrHttps(targetUrl)) {
      if (this.isSameOriginUrl(targetUrl)) {
        try {
          this.hasError = false;
          this.showTechDetails = false;
          this.webController.loadUrl(targetUrl);
        } catch (err) {
          const e: BusinessError = err as BusinessError;
          const msg: string = e.message !== undefined && e.message.length > 0 ? e.message : '页面打开失败';
          this.showToastSafe(msg, 2000);
        }
      } else {
        this.confirmAndOpenExternalUrl(targetUrl);
      }
      return;
    }
    this.showToastSafe('已拦截不受支持的链接协议', 2000);
  }

  private confirmAndOpenExternalUrl(url: string): void {
    if (this.externalPromptingUrl === url) {
      return;
    }
    this.externalPromptingUrl = url;
    const displayUrl: string = url.length > 120 ? url.substring(0, 120) + '…' : url;
    const dialogOptions: promptAction.ShowDialogOptions = {
      title: '即将前往外部网站',
      message: '该链接不属于当前从简服务域名，是否使用系统浏览器打开？\n\n' + displayUrl,
      buttons: [
        { text: '取消', color: this.colors.muted },
        { text: '在浏览器打开', color: this.colors.accent }
      ]
    };
    try {
      promptAction.showDialog(dialogOptions).then((res: promptAction.ShowDialogSuccessResponse) => {
        this.externalPromptingUrl = '';
        if (res.index === 1) {
          this.openExternalInSystemBrowser(url);
        }
      }).catch((err: BusinessError) => {
        this.externalPromptingUrl = '';
        const e: BusinessError = err;
        if (e.code !== 0) {
          // Dialog cancelled or dismissed
        }
      });
    } catch (err) {
      this.externalPromptingUrl = '';
      const e: BusinessError = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.showToastSafe('无法弹出外链确认框', 1800);
      }
    }
  }

  private openExternalInSystemBrowser(url: string): void {
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url
      };
      ctx.startAbility(want).then(() => {
        // External browser launched
      }).catch((err: BusinessError) => {
        const msg: string = err.message !== undefined && err.message.length > 0
          ? '无法打开外部浏览器：' + err.message
          : '无法打开外部浏览器';
        this.showToastSafe(msg, 2200);
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const msg: string = e.message !== undefined && e.message.length > 0
        ? '无法打开外部浏览器：' + e.message
        : '无法打开外部浏览器';
      this.showToastSafe(msg, 2200);
    }
  }

  private handleWebAlert(event: OnAlertEvent): boolean {
    if (event === undefined || event === null || event.result === undefined || event.result === null) {
      return false;
    }
    const jsResult: JsResult = event.result;
    const msg: string = event.message !== undefined && event.message !== null ? event.message : '';
    let settled: boolean = false;
    const settleConfirm = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        jsResult.handleConfirm();
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore JS result error
        }
      }
    };
    const settleCancel = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        jsResult.handleCancel();
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore JS result error
        }
      }
    };
    try {
      const dialogOptions: promptAction.ShowDialogOptions = {
        title: '页面提示',
        message: msg.length > 0 ? msg : '来自工作台页面的提示',
        buttons: [
          { text: '知道了', color: this.colors.accent }
        ]
      };
      promptAction.showDialog(dialogOptions).then((res: promptAction.ShowDialogSuccessResponse) => {
        if (res.index === 0) {
          settleConfirm();
        } else {
          settleCancel();
        }
      }).catch((err: BusinessError) => {
        const e: BusinessError = err;
        if (e.code !== 0) {
          // Dismissed
        }
        settleCancel();
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Dialog failed
      }
      settleCancel();
      return true;
    }
  }

  private handleWebConfirm(event: OnConfirmEvent): boolean {
    if (event === undefined || event === null || event.result === undefined || event.result === null) {
      return false;
    }
    const jsResult: JsResult = event.result;
    const msg: string = event.message !== undefined && event.message !== null ? event.message : '';
    let settled: boolean = false;
    const settleConfirm = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        jsResult.handleConfirm();
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore JS result error
        }
      }
    };
    const settleCancel = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        jsResult.handleCancel();
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore JS result error
        }
      }
    };
    try {
      const dialogOptions: promptAction.ShowDialogOptions = {
        title: '请确认',
        message: msg.length > 0 ? msg : '是否继续执行该操作？',
        buttons: [
          { text: '取消', color: this.colors.muted },
          { text: '确定', color: this.colors.accent }
        ]
      };
      promptAction.showDialog(dialogOptions).then((res: promptAction.ShowDialogSuccessResponse) => {
        if (res.index === 1) {
          settleConfirm();
        } else {
          settleCancel();
        }
      }).catch((err: BusinessError) => {
        const e: BusinessError = err;
        if (e.code !== 0) {
          // Dismissed
        }
        settleCancel();
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Dialog failed
      }
      settleCancel();
      return true;
    }
  }

  private handleShowFileSelector(event: OnShowFileSelectorEvent): boolean {
    if (event === undefined || event === null || event.result === undefined || event.result === null) {
      return false;
    }
    const selectorResult: FileSelectorResult = event.result;
    let settled: boolean = false;
    const finishWithFiles = (uris: string[]): void => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        selectorResult.handleFileList(uris);
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        if (e.code !== 0) {
          // Ignore file selector result error
        }
      }
    };
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const selectOptions: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
      let allowMultiple: boolean = false;
      if (event.fileSelector !== undefined && event.fileSelector !== null) {
        try {
          const mode: FileSelectorMode = event.fileSelector.getMode();
          if (mode === FileSelectorMode.FileOpenMultipleMode) {
            allowMultiple = true;
          }
          const acceptTypes: string[] = event.fileSelector.getAcceptType();
          if (acceptTypes !== undefined && acceptTypes !== null && acceptTypes.length > 0) {
            const suffixFilters: string[] = [];
            let hasMimeWildcard: boolean = false;
            for (let i: number = 0; i < acceptTypes.length; i++) {
              const rawType: string = acceptTypes[i].trim();
              if (rawType.indexOf('/') >= 0 || rawType === '*' || rawType === '*/*') {
                hasMimeWildcard = true;
                break;
              }
              if (rawType.startsWith('.') && rawType.length > 1) {
                suffixFilters.push(rawType);
              }
            }
            if (!hasMimeWildcard && suffixFilters.length > 0) {
              selectOptions.fileSuffixFilters = suffixFilters;
            }
          }
        } catch (paramErr) {
          const pe: BusinessError = paramErr as BusinessError;
          if (pe.code !== 0) {
            // Fallback to default picker options
          }
        }
      }
      selectOptions.maxSelectNumber = allowMultiple ? 9 : 1;
      const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(ctx);
      docPicker.select(selectOptions).then((uris: Array<string>) => {
        if (uris !== undefined && uris !== null && uris.length > 0) {
          finishWithFiles(uris);
        } else {
          finishWithFiles([]);
        }
      }).catch((err: BusinessError) => {
        const e: BusinessError = err;
        if (e.message !== undefined && e.message.length > 0) {
          this.showToastSafe('文件选择已取消', 1600);
        }
        finishWithFiles([]);
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.showToastSafe('无法打开系统文件选择器', 1800);
      }
      finishWithFiles([]);
      return true;
    }
  }

  private sanitizeDownloadFilename(rawName: string): string {
    const trimmed: string = rawName.trim();
    if (trimmed.length === 0) {
      return 'clarvy-download';
    }
    let out: string = '';
    for (let i: number = 0; i < trimmed.length; i++) {
      const ch: string = trimmed.charAt(i);
      const code: number = trimmed.charCodeAt(i);
      if (ch === '/' || ch === '\\' || ch === ':' || ch === '*' || ch === '?' ||
        ch === '"' || ch === '<' || ch === '>' || ch === '|' || code < 32) {
        out += '_';
      } else {
        out += ch;
      }
    }
    while (out.indexOf('..') >= 0) {
      out = out.replace('..', '_');
    }
    if (out.length === 0 || out === '.') {
      return 'clarvy-download';
    }
    return out.length > 96 ? out.substring(0, 96) : out;
  }

  private attachDownloadDelegate(): void {
    try {
      this.downloadDelegate = new webview.WebDownloadDelegate();
      this.downloadDelegate.onBeforeDownload((item: webview.WebDownloadItem) => {
        try {
          const url: string = item.getUrl();
          if (!this.isHttpOrHttps(url) && !this.isSafeSameOriginBlob(url)) {
            item.cancel();
            this.showToastSafe('已拦截不安全的下载链接', 2000);
            return;
          }
          const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
          const downloadsDir: string = ctx.filesDir + '/downloads';
          try {
            if (!fileIo.accessSync(downloadsDir)) {
              fileIo.mkdirSync(downloadsDir);
            }
          } catch (dirErr) {
            const de: BusinessError = dirErr as BusinessError;
            if (de.code !== 0) {
              try {
                fileIo.mkdirSync(downloadsDir);
              } catch (mkErr) {
                const me: BusinessError = mkErr as BusinessError;
                if (me.code !== 0) {
                  // Directory may already exist
                }
              }
            }
          }
          const safeName: string = this.sanitizeDownloadFilename(item.getSuggestedFileName());
          const targetPath: string = downloadsDir + '/' + Date.now().toString() + '_' + safeName;
          item.start(targetPath);
          this.showToastSafe('开始下载：' + safeName, 1800);
        } catch (dlErr) {
          const e: BusinessError = dlErr as BusinessError;
          if (e.code !== 0) {
            // Cancel download on failure
          }
          try {
            item.cancel();
          } catch (cancelErr) {
            const ce: BusinessError = cancelErr as BusinessError;
            if (ce.code !== 0) {
              // Ignore
            }
          }
          this.showToastSafe('无法启动文件下载', 2000);
        }
      });
      this.downloadDelegate.onDownloadFinish((item: webview.WebDownloadItem) => {
        const safeName: string = this.sanitizeDownloadFilename(item.getSuggestedFileName());
        this.showToastSafe('下载完成：' + safeName, 2200);
      });
      this.downloadDelegate.onDownloadFailed((item: webview.WebDownloadItem) => {
        const safeName: string = this.sanitizeDownloadFilename(item.getSuggestedFileName());
        this.showToastSafe('下载失败：' + safeName, 2200);
      });
      this.webController.setDownloadDelegate(this.downloadDelegate);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Download delegate unavailable on current platform
      }
    }
  }

  private handleReload(): void {
    triggerLightTap();
    this.prepareAndLoad(this.activeRoute, true);
  }

  private handlePageBegin(url: string): void {
    this.isLoading = true;
    if (this.loadProgress < 15) {
      this.loadProgress = 15;
    }
    if (url.length > 0) {
      this.currentUrl = url;
    }
  }

  private handlePageEnd(url: string): void {
    this.isLoading = false;
    this.loadProgress = 100;
    if (url.length > 0) {
      this.currentUrl = url;
    }
  }

  private handleProgressChange(progress: number): void {
    this.loadProgress = progress;
    if (progress >= 100) {
      this.isLoading = false;
    }
  }

  private handleTitleReceive(title: string): void {
    if (title.length > 0 && !title.startsWith('http://') && !title.startsWith('https://')) {
      this.pageTitle = title;
    }
  }

  private handleMainFrameError(code: number, info: string): void {
    this.hasError = true;
    this.isLoading = false;
    this.errorCode = code;
    this.errorDetail = info.length > 0 ? info : '无法连接至服务页面';
  }

  @Builder
  private buildSceneCard(item: SceneCardItem) {
    Column({ space: 10 }) {
      Row() {
        Column() {
          Text(item.glyph)
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .width(38)
        .height(38)
        .borderRadius(11)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.accentSoft)

        Blank()

        Text('›')
          .fontSize(18)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column({ space: 4 }) {
        Text(item.title)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')

        Text(item.desc)
          .fontSize(12.5)
          .lineHeight(18)
          .fontColor(this.colors.muted)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
    }
    .layoutWeight(1)
    .constraintSize({ minHeight: 136 })
    .padding(14)
    .justifyContent(FlexAlign.SpaceBetween)
    .alignItems(HorizontalAlign.Start)
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      this.openSceneCard(item);
    })
  }

  @Builder
  private buildSceneHub() {
    Scroll() {
      Column({ space: 14 }) {
        Column({ space: 5 }) {
          Text('选择工作场景')
            .fontSize(19)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .width('100%')

          Text('轻点卡片即可进入对应协作空间，随时可返回切换。')
            .fontSize(13)
            .lineHeight(19)
            .fontColor(this.colors.faint)
            .width('100%')
        }
        .width('100%')
        .padding({ top: 6, bottom: 4 })

        ForEach(this.scenePairs, (pair: SceneCardPair) => {
          Row({ space: 12 }) {
            this.buildSceneCard(pair.left)
            this.buildSceneCard(pair.right)
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
        }, (pair: SceneCardPair) => pair.id)
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 10, bottom: 28 })
    }
    .width('100%')
    .height('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
    .align(Alignment.Top)
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildWebTopBar() {
    Row({ space: 10 }) {
      Row({ space: 4 }) {
        Text('← 工作台')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .maxLines(1)
      }
      .height(34)
      .padding({ left: 11, right: 12 })
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.surface)
      .borderRadius(9)
      .border({ width: 1, color: this.colors.border })
      .onClick(() => {
        triggerLightTap();
        this.exitWebToHome();
      })

      Text(this.pageTitle)
        .fontSize(14.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .textAlign(TextAlign.Center)
        .layoutWeight(1)

      Row() {
        if (this.isLoading) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
        } else {
          Text('↻')
            .fontSize(15)
            .fontColor(this.colors.fg)
        }
      }
      .width(36)
      .height(34)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.surface)
      .borderRadius(9)
      .border({ width: 1, color: this.colors.border })
      .onClick(() => {
        this.handleReload();
      })
    }
    .width('100%')
    .padding({ left: 16, right: 16, top: 10, bottom: 10 })
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.colors.bg)
    .border({
      width: { bottom: 1 },
      color: { bottom: this.colors.border }
    })
  }

  @Builder
  private buildOfflineCard() {
    Column() {
      Column({ space: 14 }) {
        Row({ space: 8 }) {
          Column()
            .width(8)
            .height(8)
            .borderRadius(4)
            .backgroundColor(this.colors.warning)
          Text('工作台暂时无法打开')
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .alignItems(VerticalAlign.Center)

        Text('当前网络可能不太稳定，或服务正在维护中。你可以稍后重试，或先返回工作台选择其他场景。')
          .fontSize(13.5)
          .lineHeight(21)
          .fontColor(this.colors.muted)
          .width('100%')

        Row({ space: 10 }) {
          Row() {
            Text('重新加载')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
          }
          .layoutWeight(1)
          .height(42)
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.primary)
          .borderRadius(10)
          .onClick(() => {
            triggerConfirmTap();
            this.prepareAndLoad(this.activeRoute, true);
          })

          Row() {
            Text('返回工作台')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
          }
          .height(42)
          .padding({ left: 16, right: 16 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.surface)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.borderStrong })
          .onClick(() => {
            triggerLightTap();
            this.exitWebToHome();
          })
        }
        .width('100%')
        .margin({ top: 2 })

        Column({ space: 8 }) {
          Row() {
            Text('查看技术详情')
              .fontSize(12)
              .fontColor(this.colors.faint)
            Blank()
            Text(this.showTechDetails ? '收起 ▴' : '展开 ▾')
              .fontSize(12)
              .fontColor(this.colors.faint)
          }
          .width('100%')
          .padding({ top: 4, bottom: 2 })
          .onClick(() => {
            triggerLightTap();
            this.showTechDetails = !this.showTechDetails;
          })

          if (this.showTechDetails) {
            Column({ space: 4 }) {
              Text(this.currentUrl.length > 0 ? this.currentUrl : this.buildFullUrl(this.activeRoute))
                .fontSize(11.5)
                .fontColor(this.colors.muted)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              if (this.errorCode !== 0) {
                Text('代码：' + this.errorCode.toString())
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
              }
              if (this.errorDetail.length > 0) {
                Text(this.errorDetail)
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                  .maxLines(3)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
              }
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
            .padding(10)
            .backgroundColor(this.colors.code)
            .borderRadius(8)
            .border({ width: 1, color: this.colors.border })
          }
        }
        .width('100%')
      }
      .width('100%')
      .padding(18)
      .alignItems(HorizontalAlign.Start)
      .backgroundColor(this.colors.surface)
      .borderRadius(14)
      .border({ width: 1, color: this.colors.border })
    }
    .width('100%')
    .height('100%')
    .padding(20)
    .justifyContent(FlexAlign.Center)
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildPreparingCard() {
    Column({ space: 12 }) {
      LoadingProgress()
        .width(28)
        .height(28)
        .color(this.colors.accent)
      Text('正在打开工作台…')
        .fontSize(14.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
      Text('正在为你准备协作空间，请稍候')
        .fontSize(12.5)
        .fontColor(this.colors.faint)
    }
    .width('100%')
    .height('100%')
    .padding(24)
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildSessionWarningBar() {
    Row({ space: 8 }) {
      Column()
        .width(6)
        .height(6)
        .borderRadius(3)
        .backgroundColor(this.colors.warning)

      Text(this.sessionBridgeWarning)
        .fontSize(12)
        .lineHeight(17)
        .fontColor(this.colors.warning)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)

      Text('重试免登')
        .fontSize(12)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.accent)
        .padding({ left: 8, right: 8, top: 4, bottom: 4 })
        .borderRadius(7)
        .backgroundColor(this.colors.surface)
        .border({ width: 1, color: this.colors.border })
        .onClick(() => {
          triggerLightTap();
          this.prepareAndLoad(this.activeRoute, true);
        })

      Text('✕')
        .fontSize(12)
        .fontColor(this.colors.faint)
        .padding({ left: 4, right: 4, top: 4, bottom: 4 })
        .onClick(() => {
          this.sessionBridgeWarning = '';
        })
    }
    .width('100%')
    .padding({ left: 14, right: 12, top: 8, bottom: 8 })
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.colors.warningSoft)
    .border({
      width: { bottom: 1 },
      color: { bottom: this.colors.border }
    })
  }

  build() {
    Column() {
      if (!this.inWebMode) {
        this.buildSceneHub()
      } else {
        this.buildWebTopBar()

        if (this.sessionBridgeWarning.length > 0) {
          this.buildSessionWarningBar()
        }

        if (this.isLoading && this.loadProgress > 0 && this.loadProgress < 100) {
          Progress({ value: this.loadProgress, total: 100, type: ProgressType.Linear })
            .width('100%')
            .height(2)
            .color(this.colors.accent)
            .backgroundColor(Color.Transparent)
        }

        Stack({ alignContent: Alignment.Center }) {
          if (this.webMounted) {
            Web({ src: this.currentUrl, controller: this.webController })
              .width('100%')
              .height('100%')
              .backgroundColor(this.colors.bg)
              .javaScriptAccess(true)
              .domStorageAccess(true)
              .onlineImageAccess(true)
              .fileAccess(false)
              .geolocationAccess(false)
              .multiWindowAccess(true)
              .onControllerAttached(() => {
                this.attachDownloadDelegate();
              })
              .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
                return this.handleLoadIntercept(event);
              })
              .onWindowNew((event: OnWindowNewEvent) => {
                this.handleWindowNew(event);
              })
              .onAlert((event: OnAlertEvent): boolean => {
                return this.handleWebAlert(event);
              })
              .onConfirm((event: OnConfirmEvent): boolean => {
                return this.handleWebConfirm(event);
              })
              .onShowFileSelector((event: OnShowFileSelectorEvent): boolean => {
                return this.handleShowFileSelector(event);
              })
              .onProgressChange((event) => {
                if (event !== undefined && event !== null) {
                  this.handleProgressChange(event.newProgress);
                }
              })
              .onPageBegin((event) => {
                if (event !== undefined && event !== null) {
                  this.handlePageBegin(event.url);
                }
              })
              .onPageEnd((event) => {
                if (event !== undefined && event !== null) {
                  this.handlePageEnd(event.url);
                }
              })
              .onTitleReceive((event) => {
                if (event !== undefined && event !== null) {
                  this.handleTitleReceive(event.title);
                }
              })
              .onErrorReceive((event) => {
                if (event !== undefined && event !== null &&
                  event.request !== undefined && event.request !== null &&
                  event.error !== undefined && event.error !== null) {
                  if (event.request.isMainFrame()) {
                    this.handleMainFrameError(
                      event.error.getErrorCode(),
                      event.error.getErrorInfo()
                    );
                  }
                }
              })
          }

          if (this.isPreparingSession) {
            this.buildPreparingCard()
          } else if (this.hasError) {
            this.buildOfflineCard()
          }
        }
        .layoutWeight(1)
        .width('100%')
        .backgroundColor(this.colors.bg)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
  }
}
