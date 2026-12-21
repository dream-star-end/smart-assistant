import { promptAction } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  defaultServerPresets,
  HealthResult,
  ServerPreset,
  UserProfile
} from '../model/Models';
import { ChatStreamController } from '../net/ChatStreamController';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { ClarvyStore } from '../storage/ClarvyStore';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { humanizeError, serverDisplayName } from '../utils/HumanCopy';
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
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  store: ClarvyStore = new ClarvyStore();
  stream: ChatStreamController = new ChatStreamController(new ClarvyApiClient(new ClarvyStore()));
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop themeMode: string = 'system';
  onThemeModeChange: (mode: string) => void = () => {};
  onServerChange: (url: string) => void = () => {};
  onLogout: () => void = () => {};

  // Profile state
  @State userDisplayName: string = '';
  @State userEmail: string = '';
  @State userRole: string = '';
  @State userCredits: string = '--';
  @State userWalletCredits: string = '--';
  @State userPeriodCredits: string = '--';
  @State refreshingProfile: boolean = false;

  // Preferences & storage state
  @State hapticEnabled: boolean = true;
  @State cacheSizeText: string = '';
  @State clearingCache: boolean = false;

  // Server config sheet state
  @State currentServerUrl: string = 'https://38.55.252.217';
  @State serverUrlInput: string = 'https://38.55.252.217';
  @State showCustomServerInput: boolean = false;
  @State healthState: string = 'idle'; // 'idle' | 'checking' | 'ok' | 'fail'
  @State savingServer: boolean = false;

  // About & connection status disclosure (collapsed by default)
  @State aboutExpanded: boolean = false;
  @State wsState: string = 'DISCONNECTED';
  @State wsDetail: string = '';
  @State wsPingRttMs: number = 0;

  // Notice & single native bindSheet dispatcher: '' | 'server' | 'clear_cache' | 'logout'
  @State noticeMessage: string = '';
  @State noticeKind: string = 'info';
  @State activeSheet: string = '';
  @State sheetVisible: boolean = false;
  @State loggingOut: boolean = false;

  private readonly presets: ServerPreset[] = defaultServerPresets();
  private readonly themeOptions: ThemeOption[] = [
    new ThemeOption('system', '跟随系统'),
    new ThemeOption('light', '浅色'),
    new ThemeOption('dark', '深色')
  ];
  private diagTimerId: number = -1;

  aboutToAppear(): void {
    this.syncProfileFromStore();
    const savedBase: string = this.store.getBaseUrl();
    this.currentServerUrl = savedBase.length > 0 ? savedBase : 'https://38.55.252.217';
    this.serverUrlInput = this.currentServerUrl;
    this.hapticEnabled = this.store.isHapticEnabled();
    setHapticsEnabled(this.hapticEnabled);
    this.cacheSizeText = this.store.formatCacheSize();
    this.refreshProfile();
  }

  aboutToDisappear(): void {
    this.stopDiagTimer();
  }

  private startDiagTimer(): void {
    this.stopDiagTimer();
    this.diagTimerId = setInterval(() => {
      this.syncDiagnostics();
    }, 3000);
  }

  private stopDiagTimer(): void {
    if (this.diagTimerId !== -1) {
      clearInterval(this.diagTimerId);
      this.diagTimerId = -1;
    }
  }

  private openSheet(name: string): void {
    triggerLightTap();
    if (name === 'server') {
      this.serverUrlInput = this.currentServerUrl;
      this.healthState = 'idle';
      this.showCustomServerInput = !this.isPresetUrl(this.currentServerUrl);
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

  private isPresetUrl(url: string): boolean {
    for (let i = 0; i < this.presets.length; i++) {
      if (this.presets[i].baseUrl === url) {
        return true;
      }
    }
    return false;
  }

  private showToastSafe(message: string): void {
    try {
      promptAction.showToast({
        message: message,
        duration: 2000
      });
    } catch (err) {
      const e = err as BusinessError;
      this.noticeMessage = message.length > 0 ? message : e.message;
      this.noticeKind = 'info';
    }
  }

  private setNotice(kind: string, message: string): void {
    this.noticeKind = kind;
    this.noticeMessage = message;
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
    this.userRole = user.role.length > 0 ? user.role : 'user';
    this.userCredits = user.credits.length > 0 ? user.credits : '0.00';
    this.userWalletCredits = user.walletCredits.length > 0 ? user.walletCredits : '0.00';
    this.userPeriodCredits = user.periodCredits.length > 0 ? user.periodCredits : '0.00';
  }

  private getAvatarInitial(): string {
    const src: string = this.userDisplayName.length > 0 ? this.userDisplayName : this.userEmail;
    if (src.length === 0) {
      return 'C';
    }
    return src.slice(0, 1).toUpperCase();
  }

  private async refreshProfile(): Promise<void> {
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
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.syncProfileFromStore();
      }
    } finally {
      this.refreshingProfile = false;
    }
  }

  private async handleThemeSelect(mode: string): Promise<void> {
    triggerLightTap();
    try {
      await this.store.setThemeMode(mode);
    } catch (err) {
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.noticeMessage = humanizeError(0, '', e.message);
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
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.setNotice('warning', humanizeError(0, '', e.message));
      }
    }
  }

  private toggleAboutExpanded(): void {
    triggerLightTap();
    this.aboutExpanded = !this.aboutExpanded;
    if (this.aboutExpanded) {
      this.syncDiagnostics();
      this.startDiagTimer();
    } else {
      this.stopDiagTimer();
    }
  }

  private syncDiagnostics(): void {
    this.wsState = this.stream.getState();
    this.wsDetail = this.stream.getStatusDetail();
    this.wsPingRttMs = this.stream.getLastPingRttMs();
    this.cacheSizeText = this.store.formatCacheSize();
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
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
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
    this.noticeMessage = '';
    try {
      this.serverUrlInput = normalized;
      await this.store.setBaseUrl(normalized);
      this.currentServerUrl = normalized;
      this.onServerChange(normalized);
      this.closeSheet();
      const displayName: string = serverDisplayName(normalized);
      this.setNotice('success', '已切换至' + displayName);
      this.showToastSafe('已切换至' + displayName);
    } catch (err) {
      const e = err as BusinessError;
      const msg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.setNotice('warning', msg);
      this.showToastSafe(msg);
    } finally {
      this.savingServer = false;
    }
  }

  private handleReconnectStream(): void {
    triggerConfirmTap();
    this.stream.disconnect();
    this.stream.connect();
    this.syncDiagnostics();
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
      this.cacheSizeText = this.store.formatCacheSize();
      this.closeSheet();
      this.setNotice('success', '本地缓存已清理完成');
      this.showToastSafe('本地缓存已清除');
    } catch (err) {
      const e = err as BusinessError;
      const msg: string = humanizeError(0, '', e.message !== undefined ? e.message : '');
      this.setNotice('warning', msg);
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
    this.stopDiagTimer();
    try {
      await this.api.logout();
    } catch (err) {
      const e = err as BusinessError;
      if (e.message !== undefined && e.message.length > 0) {
        this.noticeMessage = '';
      }
    }

    try {
      webview.WebCookieManager.clearAllCookiesSync();
    } catch (cookieErr) {
      const ce = cookieErr as BusinessError;
      if (ce.message !== undefined && ce.message.length > 0) {
        this.noticeMessage = '';
      }
    }

    try {
      this.stream.disconnect();
      await this.store.clearAuth();
      await this.store.clearCaches();
    } catch (storeErr) {
      const se = storeErr as BusinessError;
      if (se.message !== undefined && se.message.length > 0) {
        this.noticeMessage = '';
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
      return '正在检测服务连接…';
    }
    if (this.healthState === 'ok') {
      return '服务可用';
    }
    if (this.healthState === 'fail') {
      return '服务暂不可用，请检查地址或网络';
    }
    return '';
  }

  private formatRoleLabel(role: string): string {
    if (role === 'admin' || role === 'owner') {
      return '管理员';
    }
    return '成员';
  }

  @Builder
  private buildSectionTitle(title: string) {
    Text(title)
      .fontSize(12)
      .fontWeight(FontWeight.Medium)
      .fontColor(this.colors.faint)
      .width('100%')
      .padding({ left: 4, top: 4, bottom: 2 })
  }

  @Builder
  private buildProfileCard() {
    Column({ space: 14 }) {
      Row({ space: 12 }) {
        Column() {
          Text(this.getAvatarInitial())
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
        }
        .width(44)
        .height(44)
        .borderRadius(22)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .border({ width: 1, color: this.colors.border })

        Column({ space: 3 }) {
          Row({ space: 6 }) {
            Text(this.userDisplayName.length > 0 ? this.userDisplayName : '从简用户')
              .fontSize(15.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })

            Text(this.formatRoleLabel(this.userRole))
              .fontSize(10.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
              .backgroundColor(this.colors.accentSoft)
              .borderRadius(6)
              .padding({ left: 6, right: 6, top: 2, bottom: 2 })
          }
          .alignItems(VerticalAlign.Center)

          Text(this.userEmail.length > 0 ? this.userEmail : '已登录')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        Row() {
          if (this.refreshingProfile) {
            LoadingProgress()
              .width(16)
              .height(16)
              .color(this.colors.accent)
          } else {
            Text('刷新')
              .fontSize(12)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
          }
        }
        .height(34)
        .padding({ left: 10, right: 10 })
        .justifyContent(FlexAlign.Center)
        .backgroundColor(this.colors.bg)
        .borderRadius(8)
        .border({ width: 1, color: this.colors.border })
        .onClick(() => {
          triggerLightTap();
          this.refreshProfile();
        })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row({ space: 8 }) {
        Column({ space: 4 }) {
          Text('总积分')
            .fontSize(11)
            .fontColor(this.colors.faint)
          Text(this.userCredits)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .padding(10)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.code)
        .borderRadius(8)
        .border({ width: 1, color: this.colors.border })

        Column({ space: 4 }) {
          Text('钱包余额')
            .fontSize(11)
            .fontColor(this.colors.faint)
          Text(this.userWalletCredits)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .padding(10)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.code)
        .borderRadius(8)
        .border({ width: 1, color: this.colors.border })

        Column({ space: 4 }) {
          Text('周期额度')
            .fontSize(11)
            .fontColor(this.colors.faint)
          Text(this.userPeriodCredits)
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
        }
        .layoutWeight(1)
        .padding(10)
        .alignItems(HorizontalAlign.Start)
        .backgroundColor(this.colors.code)
        .borderRadius(8)
        .border({ width: 1, color: this.colors.border })
      }
      .width('100%')
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildThemeCard() {
    Column({ space: 10 }) {
      Row() {
        Text('外观主题')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
        Blank()
        Text(this.colors.dark ? '当前深色' : '当前浅色')
          .fontSize(12)
          .fontColor(this.colors.faint)
      }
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
          .borderRadius(7)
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
      .borderRadius(9)
      .border({ width: 1, color: this.colors.border })
    }
    .width('100%')
    .padding(16)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildHapticsCard() {
    Row({ space: 12 }) {
      Column({ space: 3 }) {
        Text('触感反馈')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
        Text('切换页面与操作按钮时的轻柔震动反馈')
          .fontSize(12)
          .fontColor(this.colors.faint)
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      Toggle({ type: ToggleType.Switch, isOn: this.hapticEnabled })
        .selectedColor(this.colors.accent)
        .onChange((isOn: boolean) => {
          this.handleToggleHaptics(isOn);
        })
    }
    .width('100%')
    .padding(16)
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildStorageCard() {
    Row({ space: 10 }) {
      Column({ space: 3 }) {
        Text('清除本地缓存')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
        Text('仅释放本机临时缓存，云端对话记录不受影响')
          .fontSize(12)
          .fontColor(this.colors.faint)
      }
      .layoutWeight(1)
      .alignItems(HorizontalAlign.Start)

      Text(this.clearingCache ? '清理中...' : this.cacheSizeText)
        .fontSize(12.5)
        .fontColor(this.colors.faint)
        .maxLines(1)

      Text('›')
        .fontSize(17)
        .fontColor(this.colors.faint)
    }
    .width('100%')
    .padding(16)
    .alignItems(VerticalAlign.Center)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      if (!this.clearingCache) {
        this.openSheet('clear_cache');
      }
    })
  }

  @Builder
  private buildDiagRow(label: string, value: string) {
    Row({ space: 8 }) {
      Text(label)
        .fontSize(13)
        .fontColor(this.colors.muted)
      Blank()
      Text(value)
        .fontSize(13)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .width('100%')
    .padding({ top: 4, bottom: 4 })
  }

  @Builder
  private buildServiceAndAboutCard() {
    Column({ space: 0 }) {
      Row({ space: 8 }) {
        Text('切换服务')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
        Blank()
        Text(serverDisplayName(this.currentServerUrl))
          .fontSize(13)
          .fontColor(this.colors.faint)
          .maxLines(1)
        Text('›')
          .fontSize(17)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .padding(16)
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.openSheet('server');
      })

      Divider()
        .color(this.colors.border)
        .strokeWidth(1)
        .margin({ left: 16, right: 16 })

      Column({ space: 0 }) {
        Row({ space: 8 }) {
          Text('关于与连接状态')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
          Blank()
          Text('v1.0.0')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
          Text(this.aboutExpanded ? '▴' : '▾')
            .fontSize(13)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .padding(16)
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.toggleAboutExpanded();
        })

        if (this.aboutExpanded) {
          Column({ space: 8 }) {
            Divider()
              .color(this.colors.border)
              .strokeWidth(1)

            this.buildDiagRow('应用版本', 'v1.0.0')

            Row({ space: 8 }) {
              Text('连接状态')
                .fontSize(13)
                .fontColor(this.colors.muted)
              Blank()
              Row({ space: 6 }) {
                Column()
                  .width(7)
                  .height(7)
                  .borderRadius(4)
                  .backgroundColor(this.getWsDotColor())
                Text(this.formatWsStateLabel())
                  .fontSize(13)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
              }
              .alignItems(VerticalAlign.Center)
            }
            .width('100%')
            .padding({ top: 4, bottom: 4 })

            this.buildDiagRow(
              '网络延迟',
              this.wsPingRttMs > 0 ? this.wsPingRttMs.toString() + ' 毫秒' : '暂无'
            )

            if (this.wsDetail.length > 0) {
              Text(this.wsDetail)
                .fontSize(12)
                .lineHeight(18)
                .fontColor(this.colors.faint)
                .width('100%')
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }

            Row() {
              Text('重新连接')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
            }
            .width('100%')
            .height(40)
            .margin({ top: 4 })
            .justifyContent(FlexAlign.Center)
            .backgroundColor(this.colors.accentSoft)
            .borderRadius(9)
            .onClick(() => {
              this.handleReconnectStream();
            })
          }
          .width('100%')
          .padding({ left: 16, right: 16, bottom: 16 })
        }
      }
      .width('100%')
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  private buildServerSheet() {
    Scroll() {
      Column({ space: 14 }) {
        Row() {
          Text('切换服务')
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

        Column({ space: 8 }) {
          ForEach(this.presets, (preset: ServerPreset) => {
            Row({ space: 10 }) {
              Column({ space: 2 }) {
                Text(preset.name)
                  .fontSize(14.5)
                  .fontWeight(this.currentServerUrl === preset.baseUrl ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.currentServerUrl === preset.baseUrl ? this.colors.accent : this.colors.fg)
                Text(this.currentServerUrl === preset.baseUrl ? '当前使用中' : '官方推荐服务')
                  .fontSize(12)
                  .fontColor(this.colors.faint)
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)

              if (this.currentServerUrl === preset.baseUrl) {
                Text('✓')
                  .fontSize(15)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.accent)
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

        Column({ space: 10 }) {
          Row() {
            Text('自定义服务地址')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
            Blank()
            Text(this.showCustomServerInput ? '收起 ▴' : '展开 ▾')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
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
                .fontColor(this.healthState === 'ok' ? this.colors.success : (this.healthState === 'checking' ? this.colors.muted : this.colors.warning))
                .width('100%')
            }

            Row({ space: 10 }) {
              Row() {
                Text(this.healthState === 'checking' ? '检测中...' : '测试连接')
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
                Text(this.savingServer ? '切换中...' : '保存并切换')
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
      .padding({ left: 20, right: 20, top: 8, bottom: 28 })
    }
    .width('100%')
    .scrollable(ScrollDirection.Vertical)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  private buildClearCacheSheet() {
    Column({ space: 16 }) {
      Text('清除本地缓存')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      Text('将清除本机保存的临时对话缓存，云端历史记录不会受到影响。确定要继续吗？')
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
          Text(this.clearingCache ? '清理中...' : '确认清除')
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
    .padding({ left: 20, right: 20, top: 8, bottom: 28 })
  }

  @Builder
  private buildLogoutConfirmSheet() {
    Column({ space: 16 }) {
      Text('确认退出登录？')
        .fontSize(17)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .width('100%')

      Text('退出后将清除本机登录状态和缓存数据，下次使用需重新登录。')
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
          Text(this.loggingOut ? '正在退出...' : '确认退出')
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
    .padding({ left: 20, right: 20, top: 8, bottom: 28 })
  }

  @Builder
  private buildActiveSheet() {
    Column() {
      if (this.activeSheet === 'server') {
        this.buildServerSheet()
      } else if (this.activeSheet === 'clear_cache') {
        this.buildClearCacheSheet()
      } else if (this.activeSheet === 'logout') {
        this.buildLogoutConfirmSheet()
      }
    }
    .width('100%')
  }

  build() {
    Column() {
      Scroll() {
        Column({ space: 12 }) {
          if (this.noticeMessage.length > 0) {
            Row({ space: 8 }) {
              Text(this.noticeMessage)
                .fontSize(12.5)
                .fontColor(this.noticeKind === 'success' ? this.colors.success : this.colors.warning)
                .layoutWeight(1)
                .maxLines(2)
              Text('关闭')
                .fontSize(12)
                .fontColor(this.colors.faint)
                .padding({ left: 6, right: 4, top: 4, bottom: 4 })
                .onClick(() => {
                  triggerLightTap();
                  this.noticeMessage = '';
                })
            }
            .width('100%')
            .padding({ left: 12, right: 10, top: 8, bottom: 8 })
            .backgroundColor(this.noticeKind === 'success' ? this.colors.successSoft : this.colors.warningSoft)
            .borderRadius(10)
            .border({
              width: 1,
              color: this.noticeKind === 'success' ? this.colors.success : this.colors.warning
            })
          }

          this.buildSectionTitle('账号与积分')
          this.buildProfileCard()

          this.buildSectionTitle('外观主题')
          this.buildThemeCard()

          this.buildSectionTitle('交互手感')
          this.buildHapticsCard()

          this.buildSectionTitle('存储空间')
          this.buildStorageCard()

          this.buildSectionTitle('服务与关于')
          this.buildServiceAndAboutCard()

          Row() {
            Text('退出登录')
              .fontSize(14.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.danger)
          }
          .width('100%')
          .height(46)
          .margin({ top: 6 })
          .justifyContent(FlexAlign.Center)
          .alignItems(VerticalAlign.Center)
          .backgroundColor(this.colors.dangerSoft)
          .borderRadius(12)
          .border({ width: 1, color: this.colors.danger })
          .onClick(() => {
            this.openSheet('logout');
          })

          Text('从简 · 让复杂，从简。')
            .fontSize(11.5)
            .fontColor(this.colors.faint)
            .width('100%')
            .textAlign(TextAlign.Center)
            .padding({ top: 6, bottom: 20 })
        }
        .width('100%')
        .padding({ left: 16, right: 16, top: 12, bottom: 16 })
      }
      .width('100%')
      .height('100%')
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
