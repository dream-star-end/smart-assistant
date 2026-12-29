import { bundleManager } from '@kit.AbilityKit';
import { promptAction } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  DEFAULT_SERVER_URL,
  defaultServerPresets,
  HealthResult,
  ServerPreset,
  UserProfile
} from '../model/Models';
import { ChatStreamController, getSharedStreamController } from '../net/ChatStreamController';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { ClarvyStore, getSharedStore } from '../storage/ClarvyStore';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { formatCreditsLabel, humanizeError, serverDisplayName } from '../utils/HumanCopy';
import { setHapticsEnabled, triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

class ThemeOption {
  mode: string = '';
  label: string = '';

  constructor(mode: string, label: string) {
    this.mode = mode;
    this.label = label;
  }
}

@Component
export struct SettingsView {
  api: ClarvyApiClient = getSharedApiClient();
  store: ClarvyStore = getSharedStore();
  stream: ChatStreamController = getSharedStreamController();
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @Prop themeMode: string = 'system';
  onBack: () => void = () => {};
  onThemeModeChange: (mode: string) => void = () => {};
  onServerChange: (url: string) => void = () => {};
  onLogout: () => void = () => {};

  // Profile state (remaining balance with explicit unit, silent refresh)
  @State userDisplayName: string = '';
  @State userEmail: string = '';
  @State userCredits: string = '--';
  @State userCreditsBreakdown: string = '';

  // Preferences & storage state
  @State hapticEnabled: boolean = true;
  @State clearingCache: boolean = false;
  @State appVersion: string = '';

  // Server & connection sheet state
  @State currentServerUrl: string = DEFAULT_SERVER_URL;
  @State serverUrlInput: string = DEFAULT_SERVER_URL;
  @State showCustomServerInput: boolean = false;
  @State healthState: string = 'idle'; // 'idle' | 'checking' | 'ok' | 'fail'
  @State savingServer: boolean = false;
  @State wsState: string = 'DISCONNECTED';
  @State wsPingRttMs: number = 0;

  // Single native bindSheet dispatcher: '' | 'clear_cache' | 'logout' | 'dev'
  @State activeSheet: string = '';
  @State sheetVisible: boolean = false;
  @State loggingOut: boolean = false;

  private readonly presets: ServerPreset[] = defaultServerPresets();
  private readonly themeOptions: ThemeOption[] = [
    new ThemeOption('system', '跟随系统'),
    new ThemeOption('light', '浅色'),
    new ThemeOption('dark', '深色')
  ];
  private refreshingProfile: boolean = false;
  private aboutTapTimes: number[] = [];

  aboutToAppear(): void {
    this.syncProfileFromStore();
    const savedBase: string = this.store.getBaseUrl();
    this.currentServerUrl = savedBase.length > 0 ? savedBase : DEFAULT_SERVER_URL;
    this.serverUrlInput = this.currentServerUrl;
    this.hapticEnabled = this.store.isHapticEnabled();
    setHapticsEnabled(this.hapticEnabled);
    this.loadAppVersion();
    this.refreshProfileSilent();
  }

  private loadAppVersion(): void {
    try {
      bundleManager.getBundleInfoForSelf(bundleManager.BundleFlag.GET_BUNDLE_INFO_DEFAULT)
        .then((info: bundleManager.BundleInfo) => {
          if (info.versionName !== undefined && info.versionName.trim().length > 0) {
            this.appVersion = 'v' + info.versionName.trim();
          }
        })
        .catch(() => {});
    } catch (_err) {
      // Ignore bundle info errors in preview/test environments
    }
  }

  private openSheet(name: string): void {
    triggerLightTap();
    if (name === 'dev') {
      this.serverUrlInput = this.currentServerUrl;
      this.healthState = 'idle';
      this.showCustomServerInput = !this.isPresetUrl(this.currentServerUrl);
      this.syncDiagnosticsOnce();
    }
    this.activeSheet = name;
    this.sheetVisible = true;
  }

  private closeSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
  }

  private getSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: this.activeSheet === 'dev' ? [SheetSize.MEDIUM, SheetSize.LARGE] : [260, SheetSize.MEDIUM],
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

  private isPresetUrl(url: string): boolean {
    for (let i: number = 0; i < this.presets.length; i++) {
      if (this.presets[i].baseUrl === url) {
        return true;
      }
    }
    return false;
  }

  private showToastSafe(message: string): void {
    try {
      const opts: promptAction.ShowToastOptions = {
        message: message,
        duration: 2000
      };
      promptAction.showToast(opts);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Ignore toast errors
      }
    }
  }

  private syncProfileFromStore(): void {
    const user: UserProfile | null = this.store.getUser();
    if (user !== null) {
      this.applyUserProfile(user);
    }
  }

  private applyUserProfile(user: UserProfile): void {
    this.userDisplayName = user.displayName.length > 0
      ? user.displayName
      : (user.email.length > 0 ? user.email : '从简用户');
    this.userEmail = user.email;
    const rawCredits: string = user.credits.length > 0 ? user.credits : '0';
    this.userCredits = formatCreditsLabel(rawCredits);
    const parts: string[] = [];
    if (user.periodCredits.length > 0) {
      parts.push('周期额度 ' + formatCreditsLabel(user.periodCredits));
    }
    if (user.walletCredits.length > 0) {
      parts.push('钱包余额 ' + formatCreditsLabel(user.walletCredits));
    }
    this.userCreditsBreakdown = parts.join(' · ');
  }

  private getAvatarInitial(): string {
    const src: string = this.userDisplayName.length > 0 ? this.userDisplayName : this.userEmail;
    if (src.length === 0) {
      return '简';
    }
    return src.slice(0, 1).toUpperCase();
  }

  private async refreshProfileSilent(): Promise<void> {
    if (this.refreshingProfile) {
      return;
    }
    this.refreshingProfile = true;
    try {
      const res: ApiResult<UserProfile> = await this.api.fetchMe();
      if (res.ok && res.data !== null) {
        this.applyUserProfile(res.data);
        await this.store.saveUser(res.data);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        this.syncProfileFromStore();
      }
    } finally {
      this.refreshingProfile = false;
    }
  }

  private async handleThemeSelect(mode: string): Promise<void> {
    if (mode === this.themeMode) {
      return;
    }
    triggerLightTap();
    try {
      await this.store.setThemeMode(mode);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Continue applying theme in memory
      }
    }
    this.onThemeModeChange(mode);
  }

  private async handleToggleHaptics(enabled: boolean): Promise<void> {
    if (enabled === this.hapticEnabled) {
      return;
    }
    this.hapticEnabled = enabled;
    setHapticsEnabled(enabled);
    if (enabled) {
      triggerLightTap();
    }
    try {
      await this.store.setHapticEnabled(enabled);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.showToastSafe(humanizeError(0, '', e.message));
      }
    }
  }

  private handleAboutRowTap(): void {
    const now: number = Date.now();
    const recent: number[] = [];
    for (let i: number = 0; i < this.aboutTapTimes.length; i++) {
      if (now - this.aboutTapTimes[i] <= 1500) {
        recent.push(this.aboutTapTimes[i]);
      }
    }
    recent.push(now);
    if (recent.length >= 5) {
      this.aboutTapTimes = [];
      triggerConfirmTap();
      this.openSheet('dev');
    } else {
      this.aboutTapTimes = recent;
    }
  }

  private syncDiagnosticsOnce(): void {
    this.wsState = this.stream.getState();
    this.wsPingRttMs = this.stream.getLastPingRttMs();
  }

  private async probeServerHealth(targetUrl: string): Promise<void> {
    const normalized: string = this.api.normalizeOrigin(targetUrl);
    if (normalized.length === 0) {
      this.healthState = 'fail';
      this.showToastSafe('请输入有效的服务地址');
      return;
    }
    triggerLightTap();
    this.healthState = 'checking';
    try {
      const res: ApiResult<HealthResult> = await this.api.checkHealth(normalized);
      if (res.ok && res.data !== null && res.data.ok) {
        this.healthState = 'ok';
      } else {
        this.healthState = 'fail';
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        this.healthState = 'fail';
      } else {
        this.healthState = 'fail';
      }
    }
  }

  private async applyServerUrl(rawUrl: string): Promise<void> {
    const normalized: string = this.api.normalizeOrigin(rawUrl);
    if (normalized.length === 0) {
      this.showToastSafe('请输入有效的服务地址');
      return;
    }
    if (this.savingServer) {
      return;
    }
    triggerConfirmTap();
    this.savingServer = true;
    try {
      this.serverUrlInput = normalized;
      await this.store.setBaseUrl(normalized);
      this.currentServerUrl = normalized;
      this.onServerChange(normalized);
      this.closeSheet();
      const displayName: string = serverDisplayName(normalized);
      this.showToastSafe('已切换至' + displayName);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const msg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.showToastSafe(msg);
    } finally {
      this.savingServer = false;
    }
  }

  private handleReconnectStream(): void {
    triggerConfirmTap();
    this.stream.disconnect();
    this.stream.connect();
    this.syncDiagnosticsOnce();
    this.showToastSafe('正在重新连接…');
  }

  private async handleClearCaches(): Promise<void> {
    if (this.clearingCache) {
      return;
    }
    triggerConfirmTap();
    this.clearingCache = true;
    try {
      await this.store.clearCaches();
      this.closeSheet();
      this.showToastSafe('已清理缓存');
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const msg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.showToastSafe(msg);
    } finally {
      this.clearingCache = false;
    }
  }

  private async handleConfirmLogout(): Promise<void> {
    if (this.loggingOut) {
      return;
    }
    triggerConfirmTap();
    this.loggingOut = true;
    try {
      await this.api.logout();
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== 0) {
        // Proceed clearing local session
      }
    }

    try {
      webview.WebCookieManager.clearAllCookiesSync();
    } catch (cookieErr) {
      const ce: BusinessError = cookieErr as BusinessError;
      if (ce.code !== 0) {
        // Ignore cookie clear errors
      }
    }

    try {
      this.stream.disconnect();
      await this.store.clearAuth();
      await this.store.clearCaches();
    } catch (storeErr) {
      const se: BusinessError = storeErr as BusinessError;
      if (se.code !== 0) {
        // Proceed to logout callback
      }
    } finally {
      this.loggingOut = false;
      this.closeSheet();
    }
    this.onLogout();
  }

  private getWsDotColor(): string {
    if (this.wsState === 'READY') {
      return this.colors.success;
    }
    if (this.wsState === 'CONNECTING' || this.wsState === 'COLD_START' || this.wsState === 'RECONNECTING') {
      return this.colors.warning;
    }
    return this.colors.danger;
  }

  private formatWsStateLabel(): string {
    if (this.wsState === 'READY') {
      return '已连接';
    }
    if (this.wsState === 'CONNECTING') {
      return '正在连接';
    }
    if (this.wsState === 'COLD_START') {
      return '正在准备环境';
    }
    if (this.wsState === 'RECONNECTING') {
      return '正在重连';
    }
    return '未连接';
  }

  private formatHealthCheckText(): string {
    if (this.healthState === 'checking') {
      return '正在检测连接…';
    }
    if (this.healthState === 'ok') {
      return '服务可用';
    }
    if (this.healthState === 'fail') {
      return '连接失败，请检查地址或网络';
    }
    return '';
  }

  @Builder
  private buildNavBar() {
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

        Text('设置')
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
  private buildProfileCard() {
    Column({ space: 14 }) {
      Row({ space: 14 }) {
        Column() {
          Text(this.getAvatarInitial())
            .fontSize(19)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .width(48)
        .height(48)
        .borderRadius(24)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .border({ width: 1, color: this.colors.border })

        Column({ space: 3 }) {
          Text(this.userDisplayName.length > 0 ? this.userDisplayName : '从简用户')
            .fontSize(16)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })

          Text(this.userEmail.length > 0 ? this.userEmail : '已登录')
            .fontSize(13)
            .fontColor(this.colors.faint)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)

      Column({ space: 4 }) {
        Row() {
          Text('剩余额度')
            .fontSize(13.5)
            .fontColor(this.colors.muted)
          Blank()
          Text(this.userCredits)
            .fontSize(15.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        if (this.userCreditsBreakdown.length > 0) {
          Text(this.userCreditsBreakdown)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .width('100%')
            .textAlign(TextAlign.End)
        }
      }
      .width('100%')
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildPreferencesGroup() {
    Column({ space: 0 }) {
      // 2. 外观
      Column({ space: 12 }) {
        Text('外观')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .width('100%')

        Row({ space: 4 }) {
          ForEach(this.themeOptions, (opt: ThemeOption) => {
            Row() {
              Text(opt.label)
                .fontSize(13)
                .fontWeight(this.themeMode === opt.mode ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.themeMode === opt.mode ? this.colors.fg : this.colors.muted)
            }
            .layoutWeight(1)
            .height(36)
            .justifyContent(FlexAlign.Center)
            .backgroundColor(this.themeMode === opt.mode ? this.colors.surface : Color.Transparent)
            .borderRadius(8)
            .border({
              width: this.themeMode === opt.mode ? 1 : 0,
              color: this.themeMode === opt.mode ? this.colors.border : Color.Transparent
            })
            .onClick(() => {
              this.handleThemeSelect(opt.mode);
            })
          }, (opt: ThemeOption) => opt.mode)
        }
        .width('100%')
        .padding(3)
        .backgroundColor(this.colors.sidebar)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.border })
      }
      .width('100%')
      .padding(16)

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)
        .margin({ left: 16, right: 16 })

      // 3. 触感反馈
      Row({ space: 12 }) {
        Text('触感反馈')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)

        Toggle({ type: ToggleType.Switch, isOn: this.hapticEnabled })
          .selectedColor(this.colors.accent)
          .onChange((isOn: boolean) => {
            this.handleToggleHaptics(isOn);
          })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 13, bottom: 13 })
      .alignItems(VerticalAlign.Center)

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)
        .margin({ left: 16, right: 16 })

      // 4. 切换服务器与连接
      Row({ space: 10 }) {
        Text('切换服务器')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)

        Text(serverDisplayName(this.currentServerUrl))
          .fontSize(13)
          .fontColor(this.colors.faint)

        Image($r('app.media.ic_nav_chevron_right'))
          .width(17)
          .height(17)
          .fillColor(this.colors.faint)
      }
      .width('100%')
      .padding(16)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.openSheet('dev');
      })

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)
        .margin({ left: 16, right: 16 })

      // 5. 清理缓存
      Row({ space: 10 }) {
        Text('清理缓存')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)

        if (this.clearingCache) {
          Text('清理中…')
            .fontSize(13)
            .fontColor(this.colors.faint)
        } else {
          Image($r('app.media.ic_nav_chevron_right'))
            .width(17)
            .height(17)
            .fillColor(this.colors.faint)
        }
      }
      .width('100%')
      .padding(16)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        if (!this.clearingCache) {
          this.openSheet('clear_cache');
        }
      })

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)
        .margin({ left: 16, right: 16 })

      // 6. 关于从简
      Row({ space: 10 }) {
        Image($r('app.media.ic_brand_mark'))
          .width(22)
          .height(22)
          .borderRadius(6)
          .objectFit(ImageFit.Contain)

        Text('关于从简')
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)

        if (this.appVersion.length > 0) {
          Text(this.appVersion)
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
      }
      .width('100%')
      .padding(16)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.handleAboutRowTap();
      })
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(14)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildClearCacheSheet() {
    Column({ space: 16 }) {
      Text('清理缓存')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      Text('将清理本机保存的临时缓存，云端对话记录不受影响。确定要清理吗？')
        .fontSize(14)
        .lineHeight(22)
        .fontColor(this.colors.muted)
        .width('100%')

      Row({ space: 10 }) {
        Row() {
          Text('取消')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .onClick(() => {
          triggerLightTap();
          this.closeSheet();
        })

        Row() {
          Text(this.clearingCache ? '清理中…' : '确认清理')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.primaryFg)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.primary)
        .borderRadius(10)
        .opacity(this.clearingCache ? 0.6 : 1)
        .onClick(() => {
          this.handleClearCaches();
        })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .padding({ left: 20, right: 20, top: 8, bottom: this.bottomInsetVp + 28 })
  }

  @Builder
  private buildLogoutConfirmSheet() {
    Column({ space: 16 }) {
      Text('退出登录')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      Text('退出后将清除本机登录状态和临时缓存，下次使用需重新登录。')
        .fontSize(14)
        .lineHeight(22)
        .fontColor(this.colors.muted)
        .width('100%')

      Row({ space: 10 }) {
        Row() {
          Text('取消')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .onClick(() => {
          if (!this.loggingOut) {
            triggerLightTap();
            this.closeSheet();
          }
        })

        Row() {
          Text(this.loggingOut ? '正在退出…' : '退出登录')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.danger)
        .borderRadius(10)
        .opacity(this.loggingOut ? 0.6 : 1)
        .onClick(() => {
          this.handleConfirmLogout();
        })
      }
      .width('100%')
      .margin({ top: 4 })
    }
    .width('100%')
    .padding({ left: 20, right: 20, top: 8, bottom: this.bottomInsetVp + 28 })
  }

  @Builder
  private buildDevSheet() {
    Scroll() {
      Column({ space: 16 }) {
        Row() {
          Text('连接与服务选项')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Blank()
          Text('关闭')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
            .padding({ left: 8, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.closeSheet();
            })
        }
        .width('100%')

        // Connection status & reconnect
        Column({ space: 10 }) {
          Row() {
            Text('连接状态')
              .fontSize(13.5)
              .fontColor(this.colors.muted)
            Blank()
            Row({ space: 6 }) {
              Column()
                .width(7)
                .height(7)
                .borderRadius(4)
                .backgroundColor(this.getWsDotColor())
              Text(this.formatWsStateLabel())
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
            }
            .alignItems(VerticalAlign.Center)
          }
          .width('100%')

          if (this.wsPingRttMs > 0) {
            Row() {
              Text('延迟')
                .fontSize(13.5)
                .fontColor(this.colors.muted)
              Blank()
              Text(this.wsPingRttMs.toString() + ' ms')
                .fontSize(13.5)
                .fontColor(this.colors.fg)
            }
            .width('100%')
          }

          Row() {
            Text('重新连接')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
          }
          .width('100%')
          .height(40)
          .justifyContent(FlexAlign.Center)
          .backgroundColor(this.colors.accentSoft)
          .borderRadius(10)
          .onClick(() => {
            this.handleReconnectStream();
          })
        }
        .width('100%')
        .padding(14)
        .backgroundColor(this.colors.bg)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })

        // Server switcher
        Column({ space: 8 }) {
          Text('切换服务')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .width('100%')

          ForEach(this.presets, (preset: ServerPreset) => {
            Row({ space: 10 }) {
              Column({ space: 2 }) {
                Text(preset.name)
                  .fontSize(14.5)
                  .fontWeight(this.currentServerUrl === preset.baseUrl ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.currentServerUrl === preset.baseUrl ? this.colors.accent : this.colors.fg)
                Text(this.currentServerUrl === preset.baseUrl ? '当前使用中' : '预设服务')
                  .fontSize(12)
                  .fontColor(this.colors.faint)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)

              if (this.currentServerUrl === preset.baseUrl) {
                Image($r('app.media.ic_nav_check'))
                  .width(18)
                  .height(18)
                  .fillColor(this.colors.accent)
              }
            }
            .width('100%')
            .padding(14)
            .alignItems(VerticalAlign.Center)
            .backgroundColor(this.currentServerUrl === preset.baseUrl ? this.colors.accentSoft : this.colors.bg)
            .borderRadius(11)
            .border({
              width: 1,
              color: this.currentServerUrl === preset.baseUrl ? this.colors.accent : this.colors.border
            })
            .onClick(() => {
              this.applyServerUrl(preset.baseUrl);
            })
          }, (preset: ServerPreset) => preset.baseUrl)
        }
        .width('100%')

        // Custom server address
        Column({ space: 10 }) {
          Row() {
            Text('自定义服务地址')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
            Blank()
            Image($r('app.media.ic_nav_chevron_down'))
              .width(16)
              .height(16)
              .fillColor(this.colors.faint)
          }
          .width('100%')
          .padding({ top: 4, bottom: 2 })
          .onClick(() => {
            triggerLightTap();
            this.showCustomServerInput = !this.showCustomServerInput;
          })

          if (this.showCustomServerInput) {
            TextInput({ text: this.serverUrlInput, placeholder: '请输入以 https:// 开头的服务地址' })
              .width('100%')
              .height(44)
              .fontSize(13.5)
              .fontColor(this.colors.fg)
              .placeholderColor(this.colors.faint)
              .caretColor(this.colors.accent)
              .backgroundColor(this.colors.bg)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.borderStrong })
              .padding({ left: 12, right: 12 })
              .onChange((val: string) => {
                this.serverUrlInput = val;
                this.healthState = 'idle';
              })

            if (this.healthState !== 'idle') {
              Text(this.formatHealthCheckText())
                .fontSize(12.5)
                .fontColor(
                  this.healthState === 'ok'
                    ? this.colors.success
                    : (this.healthState === 'checking' ? this.colors.muted : this.colors.warning)
                )
                .width('100%')
            }

            Row({ space: 10 }) {
              Row() {
                Text(this.healthState === 'checking' ? '检测中…' : '测试连接')
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
              }
              .layoutWeight(1)
              .height(42)
              .justifyContent(FlexAlign.Center)
              .backgroundColor(this.colors.surface)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                this.probeServerHealth(this.serverUrlInput);
              })

              Row() {
                Text(this.savingServer ? '切换中…' : '保存并切换')
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.primaryFg)
              }
              .layoutWeight(1)
              .height(42)
              .justifyContent(FlexAlign.Center)
              .backgroundColor(this.colors.primary)
              .borderRadius(10)
              .opacity(this.savingServer ? 0.6 : 1)
              .onClick(() => {
                this.applyServerUrl(this.serverUrlInput);
              })
            }
            .width('100%')
          }
        }
        .width('100%')
      }
      .width('100%')
      .padding({ left: 20, right: 20, top: 8, bottom: this.bottomInsetVp + 28 })
    }
    .width('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  private buildActiveSheet() {
    Column() {
      if (this.activeSheet === 'clear_cache') {
        this.buildClearCacheSheet()
      } else if (this.activeSheet === 'logout') {
        this.buildLogoutConfirmSheet()
      } else if (this.activeSheet === 'dev') {
        this.buildDevSheet()
      }
    }
    .width('100%')
  }

  build() {
    Column() {
      this.buildNavBar()

      Scroll() {
        Column({ space: 14 }) {
          this.buildProfileCard()
          this.buildPreferencesGroup()

          Row() {
            Text('退出登录')
              .fontSize(15)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.danger)
          }
          .width('100%')
          .height(48)
          .margin({ top: 4 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.surface)
          .borderRadius(14)
          .border({ width: 1, color: this.colors.border })
          .onClick(() => {
            this.openSheet('logout');
          })
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: 16, bottom: this.bottomInsetVp + 28 })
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
    .bindSheet(this.sheetVisible, this.buildActiveSheet(), this.getSheetOptions())
  }
}
