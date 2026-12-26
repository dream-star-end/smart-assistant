import { webview } from '@kit.ArkWeb';
import { promptAction } from '@kit.ArkUI';
import { common, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { WebSessionCookies } from '../model/Models';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class ExploreCardItem {
  id: string = '';
  icon: Resource = $r('app.media.ic_nav_compass');
  title: string = '';
  desc: string = '';
  route: string = '';

  constructor(id: string, icon: Resource, title: string, desc: string, route: string) {
    this.id = id;
    this.icon = icon;
    this.title = title;
    this.desc = desc;
    this.route = route;
  }
}

@Component
export struct WorkbenchView {
  api: ClarvyApiClient = getSharedApiClient();
  @Prop @Watch('onColorsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop targetRoute: string = '';
  @Prop targetTitle: string = '';
  @Prop @Watch('onOpenRouteTickChange') openRouteTick: number = 0;
  @Prop @Watch('onReloadTickChange') reloadTick: number = 0;
  @Prop @Watch('onBackTickChange') backTick: number = 0;
  onBack: () => void = () => {};
  onCanGoBackChange: (canGoBack: boolean) => void = () => {};

  @State inWebMode: boolean = false;
  @State activeRoute: string = '/';
  @State currentUrl: string = '';
  @State pageTitle: string = '探索';
  @State loadProgress: number = 0;
  @State isLoading: boolean = false;
  @State isPreparingSession: boolean = false;
  @State webMounted: boolean = false;
  @State hasError: boolean = false;

  private webController: webview.WebviewController = new webview.WebviewController();
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private cookieInjectedBaseUrl: string = '';
  private requestSeq: number = 0;
  private openedFromHub: boolean = false;
  private lastOpenRouteAt: number = 0;
  private lastOpenRouteValue: string = '';
  private externalPromptingUrl: string = '';
  private allowExternalInWebView: boolean = false;

  private readonly exploreCards: ExploreCardItem[] = [
    new ExploreCardItem(
      'studio',
      $r('app.media.ic_nav_image'),
      '媒体工坊',
      'AI 生图、视频剪辑与配音创作',
      '/studio'
    ),
    new ExploreCardItem(
      'experts',
      $r('app.media.ic_nav_spark'),
      '专家与技能',
      '按场景挑选专属智能助手',
      '/experts'
    ),
    new ExploreCardItem(
      'web',
      $r('app.media.ic_nav_compass'),
      '网页版从简',
      '打开完整网页端，管理全部文件与项目',
      '/'
    )
  ];

  aboutToAppear(): void {
    this.webMounted = false;
    this.hasError = false;
    if (this.openRouteTick > 0 && this.targetRoute.trim().length > 0) {
      this.openWebRoute(this.targetRoute, this.targetTitle, false);
    } else {
      this.inWebMode = false;
      this.openedFromHub = false;
      this.onCanGoBackChange(false);
    }
  }

  aboutToDisappear(): void {
    this.releaseWebContextQuietly();
    this.onCanGoBackChange(false);
  }

  private releaseWebContextQuietly(): void {
    if (!this.webMounted) {
      return;
    }
    try {
      this.webController.stop();
    } catch (_stopErr) {
      // Ignore stop error
    }
    try {
      this.webController.loadUrl('about:blank');
    } catch (_blankErr) {
      // Ignore blank load error
    }
  }

  onOpenRouteTickChange(): void {
    const trimmedRoute: string = this.targetRoute.trim();
    if (trimmedRoute.length === 0) {
      this.exitWebToHome();
      return;
    }
    this.openWebRoute(trimmedRoute, this.targetTitle, false);
  }

  onReloadTickChange(): void {
    this.cookieInjectedBaseUrl = '';
    if (this.inWebMode) {
      this.prepareAndLoad(this.activeRoute, this.pageTitle, true);
    }
  }

  onBackTickChange(): void {
    this.handleBackAction();
  }

  onColorsChanged(): void {
    this.syncThemeToWebPage();
  }

  private syncThemeToWebPage(): void {
    if (!this.webMounted || !this.inWebMode) {
      return;
    }
    const isDark: boolean = this.colors.dark;
    const mode: string = isDark ? 'dark' : 'light';
    const js: string =
      '(function(){try{' +
      'try{localStorage.setItem("oc_theme","' + mode + '");}catch(e){}' +
      'var d=document.documentElement;' +
      'if(d){' +
      'd.classList.toggle("dark",' + (isDark ? 'true' : 'false') + ');' +
      'd.setAttribute("data-theme","' + mode + '");' +
      'd.style.colorScheme="' + mode + '";' +
      '}' +
      'window.dispatchEvent(new CustomEvent("clarvy-theme-change",{detail:{theme:"' + mode + '"}}));' +
      '}catch(e){}})();';
    try {
      this.webController.runJavaScript(js).catch((_err: BusinessError) => {
        // Ignore script injection failures before page commit
      });
    } catch (_err) {
      // Ignore controller errors when detached
    }
  }

  private handleBackAction(): void {
    if (!this.inWebMode) {
      this.onCanGoBackChange(false);
      this.onBack();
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
          this.webController.backward();
          this.onCanGoBackChange(true);
          return;
        } catch (backErr) {
          const be: BusinessError = backErr as BusinessError;
          if (be.code !== 0) {
            // Fall through to exit web view
          }
        }
      }
    }
    if (this.openedFromHub) {
      this.exitWebToHome();
    } else {
      this.exitWebToHome();
      this.onBack();
    }
  }

  private openExploreCard(item: ExploreCardItem): void {
    triggerLightTap();
    this.openWebRoute(item.route, item.title, true);
  }

  private openWebRoute(route: string, customTitle: string, fromHub: boolean): void {
    const normalized: string = this.normalizeRoute(route);
    const now: number = Date.now();
    if (
      this.inWebMode &&
      this.lastOpenRouteValue === normalized &&
      this.openedFromHub === fromHub &&
      (now - this.lastOpenRouteAt) < 120
    ) {
      return;
    }
    this.lastOpenRouteAt = now;
    this.lastOpenRouteValue = normalized;
    this.openedFromHub = fromHub;
    if (!this.webMounted) {
      this.webController = new webview.WebviewController();
    }
    this.inWebMode = true;
    this.onCanGoBackChange(true);
    const trimmedTitle: string = customTitle.trim();
    const resolvedTitle: string = trimmedTitle.length > 0
      ? trimmedTitle
      : this.getRouteDisplayName(normalized);
    this.prepareAndLoad(normalized, resolvedTitle, false);
  }

  private exitWebToHome(): void {
    this.requestSeq += 1;
    this.lastOpenRouteAt = 0;
    this.lastOpenRouteValue = '';
    this.openedFromHub = false;
    this.allowExternalInWebView = false;
    this.releaseWebContextQuietly();
    this.inWebMode = false;
    this.webMounted = false;
    this.isLoading = false;
    this.isPreparingSession = false;
    this.hasError = false;
    this.loadProgress = 0;
    this.pageTitle = '探索';
    this.onCanGoBackChange(false);
  }

  private getEffectiveBaseUrl(): string {
    const base: string = this.api.normalizeOrigin(this.api.getBaseUrl());
    return base.length > 0 ? base : 'https://38.55.252.217';
  }

  private normalizeRoute(raw: string): string {
    const trimmed: string = raw.trim();
    if (trimmed.length === 0) {
      return '/';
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
    for (let i: number = 0; i < this.exploreCards.length; i++) {
      if (this.exploreCards[i].route === route) {
        return this.exploreCards[i].title;
      }
    }
    if (route.startsWith('/s/')) {
      return '交互视图';
    }
    return '网页版从简';
  }

  private async prepareAndLoad(route: string, title: string, forceSessionBridge: boolean): Promise<void> {
    this.requestSeq += 1;
    const seq: number = this.requestSeq;
    const normalized: string = this.normalizeRoute(route);
    this.activeRoute = normalized;
    this.allowExternalInWebView = normalized.startsWith('http://') || normalized.startsWith('https://');
    this.pageTitle = title.length > 0 ? title : this.getRouteDisplayName(normalized);
    this.hasError = false;
    this.isLoading = true;
    this.loadProgress = 12;

    const effectiveBase: string = this.getEffectiveBaseUrl();
    const needBridge: boolean = forceSessionBridge || this.cookieInjectedBaseUrl !== effectiveBase;

    if (needBridge) {
      this.isPreparingSession = !this.webMounted;
      await this.injectWebSessionCookiesSilent(effectiveBase);
      if (seq !== this.requestSeq || !this.inWebMode) {
        return;
      }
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
        if (e.code !== 0) {
          // Mark page load error
        }
        this.hasError = true;
        this.isLoading = false;
      }
    } else {
      this.webMounted = true;
    }
  }

  private async injectWebSessionCookiesSilent(baseUrl: string): Promise<void> {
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
              if (ce.code !== 0) {
                // Continue with remaining cookies
              }
            }
          }
        }
        if (injectedCount > 0) {
          try {
            await webview.WebCookieManager.saveCookieAsync();
          } catch (saveErr) {
            const se: BusinessError = saveErr as BusinessError;
            if (se.code !== 0) {
              // Cookies remain available in memory
            }
          }
          this.cookieInjectedBaseUrl = baseUrl;
        }
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Silent fallback: proceed to load target page
      }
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
    if (
      scheme === 'file' ||
      scheme === 'javascript' ||
      scheme === 'vbscript' ||
      scheme === 'data' ||
      scheme === 'content'
    ) {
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
        this.showToastSafe('已拦截不安全的链接', 2000);
      }
      return true;
    }
    if (this.isHttpOrHttps(trimmed)) {
      if (this.isSameOriginUrl(trimmed) || this.allowExternalInWebView) {
        return false;
      }
      if (event.data.isMainFrame()) {
        this.confirmAndOpenExternalUrl(trimmed);
      }
      return true;
    }
    if (event.data.isMainFrame() && event.data.isRequestGesture()) {
      this.showToastSafe('暂不支持打开此类链接', 2000);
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
      this.showToastSafe('已拦截不安全的链接', 2000);
      return;
    }
    if (this.isHttpOrHttps(targetUrl)) {
      if (this.isSameOriginUrl(targetUrl)) {
        try {
          this.hasError = false;
          this.webController.loadUrl(targetUrl);
        } catch (err) {
          const e: BusinessError = err as BusinessError;
          if (e.code !== 0) {
            this.showToastSafe('页面打开失败', 2000);
          }
        }
      } else {
        this.confirmAndOpenExternalUrl(targetUrl);
      }
      return;
    }
    this.showToastSafe('暂不支持打开此类链接', 2000);
  }

  private confirmAndOpenExternalUrl(url: string): void {
    if (this.externalPromptingUrl === url) {
      return;
    }
    this.externalPromptingUrl = url;
    const dialogOptions: promptAction.ShowDialogOptions = {
      title: '前往外部网页',
      message: '即将使用系统浏览器打开外部链接，是否继续？',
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
        if (err.code !== 0) {
          // Dialog dismissed
        }
      });
    } catch (err) {
      this.externalPromptingUrl = '';
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        this.showToastSafe('无法打开外部链接', 1800);
      }
    }
  }

  private handleOpenCurrentExternal(): void {
    triggerLightTap();
    const target: string = this.currentUrl.length > 0
      ? this.currentUrl
      : this.buildFullUrl(this.activeRoute);
    if (this.isHttpOrHttps(target)) {
      this.openExternalInSystemBrowser(target);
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
        // Launched external browser
      }).catch((err: BusinessError) => {
        if (err.code !== 0) {
          this.showToastSafe('无法打开系统浏览器', 2000);
        }
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        this.showToastSafe('无法打开系统浏览器', 2000);
      }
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
        title: '提示',
        message: msg.length > 0 ? msg : '页面消息提示',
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
        if (err.code !== 0) {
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
        if (err.code !== 0) {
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
        if (err.code !== 0) {
          // Cancelled or unavailable
        }
        finishWithFiles([]);
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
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
      if (
        ch === '/' || ch === '\\' || ch === ':' || ch === '*' || ch === '?' ||
        ch === '"' || ch === '<' || ch === '>' || ch === '|' || code < 32
      ) {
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
            this.showToastSafe('已拦截不安全的下载', 2000);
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
            // Cancel on failure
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
        // Download delegate unavailable
      }
    }
  }

  private handleReload(): void {
    triggerLightTap();
    this.prepareAndLoad(this.activeRoute, this.pageTitle, true);
  }

  private handlePageBegin(url: string): void {
    this.isLoading = true;
    if (this.loadProgress < 15) {
      this.loadProgress = 15;
    }
    if (url.length > 0) {
      this.currentUrl = url;
    }
    this.syncThemeToWebPage();
  }

  private handlePageEnd(url: string): void {
    this.isLoading = false;
    this.loadProgress = 100;
    if (url.length > 0) {
      this.currentUrl = url;
    }
    this.syncThemeToWebPage();
  }

  private handleProgressChange(progress: number): void {
    this.loadProgress = progress;
    if (progress >= 100) {
      this.isLoading = false;
    }
  }

  private handleTitleReceive(title: string): void {
    const trimmed: string = title.trim();
    if (
      trimmed.length > 0 &&
      !trimmed.startsWith('http://') &&
      !trimmed.startsWith('https://') &&
      trimmed !== 'about:blank'
    ) {
      this.pageTitle = trimmed;
    }
  }

  private handleMainFrameError(): void {
    this.hasError = true;
    this.isLoading = false;
  }

  @Builder
  private buildExploreTopBar() {
    Column() {
      Row() {
        Row() {
          Image($r('app.media.ic_nav_back'))
            .width(20)
            .height(20)
            .fillColor(this.colors.fg)
        }
        .width(40)
        .height(40)
        .borderRadius(10)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          triggerLightTap();
          this.onBack();
        })

        Text('探索')
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .textAlign(TextAlign.Center)
          .layoutWeight(1)

        Row()
          .width(40)
          .height(40)
      }
      .width('100%')
      .height(52)
      .padding({ left: 10, right: 10 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.topInsetVp })
    .backgroundColor(this.colors.bg)
    .border({
      width: { bottom: 1 },
      color: { bottom: this.colors.border }
    })
  }

  @Builder
  private buildExploreCard(item: ExploreCardItem) {
    Row({ space: 14 }) {
      Row() {
        Image(item.icon)
          .width(22)
          .height(22)
          .fillColor(this.colors.accent)
      }
      .width(46)
      .height(46)
      .borderRadius(13)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.accentSoft)

      Column({ space: 4 }) {
        Text(item.title)
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')

        Text(item.desc)
          .fontSize(13)
          .lineHeight(19)
          .fontColor(this.colors.muted)
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .width('100%')
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      Image($r('app.media.ic_nav_chevron_right'))
        .width(18)
        .height(18)
        .fillColor(this.colors.faint)
    }
    .width('100%')
    .padding(18)
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.colors.surface)
    .borderRadius(16)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      this.openExploreCard(item);
    })
  }

  @Builder
  private buildExploreHome() {
    Column() {
      this.buildExploreTopBar()

      Scroll() {
        Column({ space: 12 }) {
          ForEach(this.exploreCards, (item: ExploreCardItem) => {
            this.buildExploreCard(item)
          }, (item: ExploreCardItem) => item.id)
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: 18, bottom: this.bottomInsetVp + 28 })
      }
      .layoutWeight(1)
      .width('100%')
      .scrollable(ScrollDirection.Vertical)
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
      .align(Alignment.Top)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildWebTopBar() {
    Column() {
      Row({ space: 4 }) {
        Row() {
          Image($r('app.media.ic_nav_back'))
            .width(20)
            .height(20)
            .fillColor(this.colors.fg)
        }
        .width(40)
        .height(40)
        .borderRadius(10)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          triggerLightTap();
          this.handleBackAction();
        })

        Text(this.pageTitle)
          .fontSize(15.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .textAlign(TextAlign.Center)
          .layoutWeight(1)

        Row({ space: 2 }) {
          Row() {
            if (this.isLoading) {
              LoadingProgress()
                .width(17)
                .height(17)
                .color(this.colors.accent)
            } else {
              Image($r('app.media.ic_nav_refresh'))
                .width(19)
                .height(19)
                .fillColor(this.colors.fg)
            }
          }
          .width(38)
          .height(38)
          .borderRadius(10)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.handleReload();
          })

          Row() {
            Image($r('app.media.ic_nav_external'))
              .width(19)
              .height(19)
              .fillColor(this.colors.fg)
          }
          .width(38)
          .height(38)
          .borderRadius(10)
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.handleOpenCurrentExternal();
          })
        }
      }
      .width('100%')
      .height(52)
      .padding({ left: 10, right: 10 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .padding({ top: this.topInsetVp })
    .backgroundColor(this.colors.bg)
    .border({
      width: { bottom: 1 },
      color: { bottom: this.colors.border }
    })
  }

  @Builder
  private buildPreparingCard() {
    Column({ space: 12 }) {
      LoadingProgress()
        .width(26)
        .height(26)
        .color(this.colors.accent)
      Text('正在打开…')
        .fontSize(14)
        .fontColor(this.colors.muted)
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor(this.colors.bg)
  }

  @Builder
  private buildErrorCard() {
    Column() {
      Column({ space: 14 }) {
        Text('页面加载失败，请检查网络后重试')
          .fontSize(14.5)
          .lineHeight(22)
          .fontColor(this.colors.fg)
          .textAlign(TextAlign.Center)
          .width('100%')

        Row() {
          Text('重试')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .width(128)
        .height(42)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(10)
        .onClick(() => {
          triggerConfirmTap();
          this.prepareAndLoad(this.activeRoute, this.pageTitle, true);
        })
      }
      .width('100%')
      .padding(24)
      .alignItems(HorizontalAlign.Center)
      .backgroundColor(this.colors.surface)
      .borderRadius(16)
      .border({ width: 1, color: this.colors.border })
    }
    .width('100%')
    .height('100%')
    .padding(24)
    .justifyContent(FlexAlign.Center)
    .backgroundColor(this.colors.bg)
  }

  build() {
    Column() {
      if (!this.inWebMode) {
        this.buildExploreHome()
      } else {
        this.buildWebTopBar()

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
              .darkMode(this.colors.dark ? WebDarkMode.On : WebDarkMode.Off)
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
                if (
                  event !== undefined &&
                  event !== null &&
                  event.request !== undefined &&
                  event.request !== null &&
                  event.error !== undefined &&
                  event.error !== null
                ) {
                  if (event.request.isMainFrame()) {
                    this.handleMainFrameError();
                  }
                }
              })
          }

          if (this.isPreparingSession) {
            this.buildPreparingCard()
          } else if (this.hasError) {
            this.buildErrorCard()
          }
        }
        .layoutWeight(1)
        .width('100%')
        .padding({ bottom: this.bottomInsetVp })
        .backgroundColor(this.colors.bg)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
  }
}
