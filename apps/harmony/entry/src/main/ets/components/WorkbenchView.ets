import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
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

  private webController: webview.WebviewController = new webview.WebviewController();
  private cookieInjectedBaseUrl: string = '';
  private requestSeq: number = 0;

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
    this.inWebMode = false;
    this.webMounted = false;
    this.hasError = false;
    this.showTechDetails = false;
    this.onCanGoBackChange(false);
  }

  aboutToDisappear(): void {
    this.onCanGoBackChange(false);
  }

  onTargetRouteChange(): void {
    const nextRoute: string = this.normalizeRoute(this.targetRoute);
    this.openSceneRoute(nextRoute);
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
        const e = err as BusinessError;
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
          const be = backErr as BusinessError;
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
    this.inWebMode = false;
    this.webMounted = false;
    this.isLoading = false;
    this.isPreparingSession = false;
    this.hasError = false;
    this.showTechDetails = false;
    this.loadProgress = 0;
    this.webController = new webview.WebviewController();
    this.onCanGoBackChange(false);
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
    const base: string = this.api.normalizeOrigin(this.api.getBaseUrl());
    const origin: string = base.length > 0 ? base : 'https://38.55.252.217';
    if (route === '/') {
      return origin + '/';
    }
    return origin + route;
  }

  private getRouteDisplayName(route: string): string {
    for (let i = 0; i < this.sceneCards.length; i++) {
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

    const baseUrl: string = this.api.normalizeOrigin(this.api.getBaseUrl());
    const effectiveBase: string = baseUrl.length > 0 ? baseUrl : 'https://38.55.252.217';
    const needBridge: boolean = forceSessionBridge || this.cookieInjectedBaseUrl !== effectiveBase;

    if (needBridge) {
      this.isPreparingSession = !this.webMounted;
      await this.injectWebSessionCookies(effectiveBase);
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
        const e = err as BusinessError;
        this.hasError = true;
        this.isLoading = false;
        this.errorCode = e.code !== undefined ? e.code : -1;
        this.errorDetail = e.message !== undefined && e.message.length > 0 ? e.message : '页面加载失败';
      }
    } else {
      this.webMounted = true;
    }
  }

  private async injectWebSessionCookies(baseUrl: string): Promise<void> {
    try {
      const res: ApiResult<WebSessionCookies> = await this.api.createWebSession();
      if (res.ok && res.data !== null && res.data.setCookies.length > 0) {
        let injectedCount: number = 0;
        const cookies: string[] = res.data.setCookies;
        for (let i = 0; i < cookies.length; i++) {
          const cookieStr: string = cookies[i];
          if (cookieStr.length > 0) {
            try {
              webview.WebCookieManager.configCookieSync(baseUrl, cookieStr);
              injectedCount += 1;
            } catch (cookieErr) {
              const ce = cookieErr as BusinessError;
              if (ce.message !== undefined && ce.message.length > 0) {
                // Ignore individual cookie write errors; WebView can still load directly
              }
            }
          }
        }
        if (injectedCount > 0) {
          this.cookieInjectedBaseUrl = baseUrl;
        }
      }
    } catch (err) {
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        // Fallback to direct page load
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

  build() {
    Column() {
      if (!this.inWebMode) {
        this.buildSceneHub()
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
              .javaScriptAccess(true)
              .domStorageAccess(true)
              .onlineImageAccess(true)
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
