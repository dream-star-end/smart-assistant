import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { promptAction } from '@kit.ArkUI';
import {
  defaultServerPresets,
  HealthResult,
  PublicConfig,
  ServerPreset,
  UserProfile
} from '../model/Models';
import { ClarvyStore } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { humanizeError, serverDisplayName } from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

@Component
export struct LoginView {
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  store: ClarvyStore = new ClarvyStore();
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @StorageProp('clarvy_keyboard_height_vp') keyboardHeightVp: number = 0;
  onLoginSuccess: (user: UserProfile, baseUrl: string) => void = () => {};

  @State presets: ServerPreset[] = defaultServerPresets();
  @State serverUrl: string = 'https://38.55.252.217';
  @State customServerExpanded: boolean = false;
  @State healthState: string = 'idle'; // 'idle' | 'checking' | 'ok' | 'fail'
  @State turnstileRequired: boolean = false;

  @State emailInput: string = '';
  @State passwordInput: string = '';
  @State tokenInput: string = '';
  @State submitting: boolean = false;
  @State tokenSubmitting: boolean = false;
  @State errorMessage: string = '';
  @State tokenErrorMessage: string = '';

  @State optionsSheetVisible: boolean = false;
  @State tokenSectionExpanded: boolean = false;

  private healthSeq: number = 0;

  aboutToAppear(): void {
    const savedUrl: string = this.store.getBaseUrl();
    if (savedUrl.length > 0) {
      this.serverUrl = savedUrl;
    }
    this.customServerExpanded = !this.isPresetUrl(this.serverUrl);
    this.probeServer(this.serverUrl);
  }

  private isPresetUrl(url: string): boolean {
    const normalized: string = this.api.normalizeOrigin(url);
    for (let i: number = 0; i < this.presets.length; i++) {
      if (this.api.normalizeOrigin(this.presets[i].baseUrl) === normalized) {
        return true;
      }
    }
    return false;
  }

  private isPresetSelected(preset: ServerPreset): boolean {
    if (this.customServerExpanded) {
      return false;
    }
    return this.api.normalizeOrigin(this.serverUrl) === this.api.normalizeOrigin(preset.baseUrl);
  }

  private getPresetLabel(preset: ServerPreset): string {
    return serverDisplayName(preset.baseUrl);
  }

  private getCurrentServerName(): string {
    return serverDisplayName(this.serverUrl);
  }

  private selectPreset(preset: ServerPreset): void {
    triggerLightTap();
    this.customServerExpanded = false;
    this.serverUrl = preset.baseUrl;
    this.errorMessage = '';
    this.tokenErrorMessage = '';
    this.probeServer(preset.baseUrl);
  }

  private selectCustomServer(): void {
    triggerLightTap();
    this.customServerExpanded = true;
    this.errorMessage = '';
    this.tokenErrorMessage = '';
  }

  private probeServer(rawUrl: string): void {
    const target: string = this.api.normalizeOrigin(rawUrl);
    if (target.length === 0) {
      this.healthState = 'fail';
      return;
    }
    this.healthSeq += 1;
    const mySeq: number = this.healthSeq;
    this.healthState = 'checking';

    this.api.checkHealth(target).then((res: ApiResult<HealthResult>) => {
      if (mySeq !== this.healthSeq) {
        return;
      }
      if (res.ok && res.data !== null && res.data.ok) {
        this.healthState = 'ok';
      } else {
        this.healthState = 'fail';
      }
    }).catch(() => {
      if (mySeq !== this.healthSeq) {
        return;
      }
      this.healthState = 'fail';
    });

    this.api.fetchPublicConfig(target).then((cfgRes: ApiResult<PublicConfig>) => {
      if (mySeq !== this.healthSeq) {
        return;
      }
      if (cfgRes.ok && cfgRes.data !== null) {
        this.turnstileRequired = !cfgRes.data.turnstileBypass;
      } else {
        this.turnstileRequired = false;
      }
    }).catch(() => {
      if (mySeq === this.healthSeq) {
        this.turnstileRequired = false;
      }
    });
  }

  private getHealthDotColor(): string {
    if (this.healthState === 'ok') {
      return this.colors.success;
    }
    if (this.healthState === 'checking') {
      return this.colors.warning;
    }
    if (this.healthState === 'fail') {
      return this.colors.danger;
    }
    return this.colors.statusIdle;
  }

  private getHealthLabel(): string {
    if (this.healthState === 'ok') {
      return '服务可用';
    }
    if (this.healthState === 'checking') {
      return '检测中...';
    }
    if (this.healthState === 'fail') {
      return '暂不可用';
    }
    return '待检测';
  }

  private handlePasteToken(): void {
    triggerLightTap();
    try {
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      const data: pasteboard.PasteData = sysPasteboard.getDataSync();
      const text: string = data.getPrimaryText();
      if (text !== undefined && text.trim().length > 0) {
        this.tokenInput = text.trim();
        this.tokenErrorMessage = '';
        promptAction.showToast({ message: '已粘贴访问令牌', duration: 1500 });
      } else {
        promptAction.showToast({ message: '剪贴板为空', duration: 1500 });
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const tip: string = e.code !== undefined ? '请长按输入框手动粘贴' : '请长按输入框手动粘贴';
      promptAction.showToast({ message: tip, duration: 1800 });
    }
  }

  private canSubmitPassword(): boolean {
    if (this.submitting) {
      return false;
    }
    if (this.api.normalizeOrigin(this.serverUrl).length === 0) {
      return false;
    }
    return this.emailInput.trim().length > 0 && this.passwordInput.length > 0;
  }

  private canSubmitToken(): boolean {
    if (this.tokenSubmitting) {
      return false;
    }
    if (this.api.normalizeOrigin(this.serverUrl).length === 0) {
      return false;
    }
    return this.tokenInput.trim().length > 0;
  }

  private formatLoginError(code: string, message: string, statusCode: number): string {
    if (code === 'INVALID_CREDENTIALS') {
      return '账号或登录信息有误，请核对后重试';
    }
    if (code === 'TURNSTILE_FAILED') {
      return '当前服务需验证身份，请在底部切换「访问令牌」登录';
    }
    if (code === 'EMAIL_NOT_VERIFIED') {
      return '账号邮箱尚未验证，请先完成邮件验证';
    }
    return humanizeError(statusCode, code, message);
  }

  private handlePasswordSubmit(): void {
    if (this.submitting) {
      return;
    }
    const targetUrl: string = this.api.normalizeOrigin(this.serverUrl);
    if (targetUrl.length === 0) {
      this.errorMessage = '请输入有效的服务地址';
      return;
    }
    const email: string = this.emailInput.trim();
    const password: string = this.passwordInput;
    if (email.length === 0 || password.length === 0) {
      this.errorMessage = '请填写邮箱账号与登录密码';
      return;
    }
    triggerConfirmTap();
    this.submitting = true;
    this.errorMessage = '';
    this.api.loginWithPassword(targetUrl, email, password).then((res: ApiResult<UserProfile>) => {
      this.submitting = false;
      if (res.ok && res.data !== null) {
        this.onLoginSuccess(res.data, targetUrl);
      } else {
        this.errorMessage = this.formatLoginError(res.errorCode, res.errorMessage, res.statusCode);
      }
    }).catch((err: Object) => {
      this.submitting = false;
      const e: BusinessError = err as BusinessError;
      const rawMsg: string = e.message !== undefined ? e.message : '';
      this.errorMessage = humanizeError(0, '', rawMsg);
    });
  }

  private handleTokenSubmit(): void {
    if (this.tokenSubmitting) {
      return;
    }
    const targetUrl: string = this.api.normalizeOrigin(this.serverUrl);
    if (targetUrl.length === 0) {
      this.tokenErrorMessage = '请输入有效的服务地址';
      return;
    }
    const token: string = this.tokenInput.trim();
    if (token.length === 0) {
      this.tokenErrorMessage = '请输入访问令牌';
      return;
    }
    triggerConfirmTap();
    this.tokenSubmitting = true;
    this.tokenErrorMessage = '';
    this.api.loginWithToken(targetUrl, token).then((res: ApiResult<UserProfile>) => {
      this.tokenSubmitting = false;
      if (res.ok && res.data !== null) {
        this.optionsSheetVisible = false;
        this.onLoginSuccess(res.data, targetUrl);
      } else {
        this.tokenErrorMessage = this.formatLoginError(res.errorCode, res.errorMessage, res.statusCode);
      }
    }).catch((err: Object) => {
      this.tokenSubmitting = false;
      const e: BusinessError = err as BusinessError;
      const rawMsg: string = e.message !== undefined ? e.message : '';
      const friendly: string = humanizeError(0, '', rawMsg);
      this.tokenErrorMessage = friendly.length > 0 ? friendly : '令牌校验失败，请检查网络或重新获取';
    });
  }

  private openOptionsSheet(expandToken: boolean): void {
    triggerLightTap();
    this.tokenSectionExpanded = expandToken;
    this.tokenErrorMessage = '';
    this.optionsSheetVisible = true;
  }

  private buildOptionsSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.optionsSheetVisible = false;
      }
    };
    return opts;
  }

  private getEffectiveBottomPadding(): number {
    return (this.keyboardHeightVp > 0 ? this.keyboardHeightVp : this.bottomInsetVp) + 24;
  }

  @Builder
  BrandLogoBuilder() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width(56)
        .height(56)
        .borderRadius(16)
        .linearGradient({
          angle: 135,
          colors: [
            ['#7EC2FF', 0.0],
            ['#2C84EC', 1.0]
          ]
        })
        .shadow({
          radius: 16,
          color: '#332C84EC',
          offsetX: 0,
          offsetY: 6
        })
      Text('C')
        .fontSize(27)
        .fontWeight(FontWeight.Bold)
        .fontColor('#F7F8FA')
        .fontFamily('HarmonyOS Sans SC')
    }
    .width(56)
    .height(56)
  }

  @Builder
  AuthCardBuilder() {
    Column({ space: 16 }) {
      Column({ space: 6 }) {
        Text('邮箱')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
        TextInput({ text: this.emailInput, placeholder: '请输入邮箱地址' })
          .type(InputType.Email)
          .width('100%')
          .height(48)
          .fontSize(15)
          .fontColor(this.colors.fg)
          .placeholderColor(this.colors.faint)
          .backgroundColor(this.colors.bg)
          .borderRadius(12)
          .border({ width: 1, color: this.colors.borderStrong })
          .padding({ left: 14, right: 14 })
          .onChange((val: string) => {
            this.emailInput = val;
            if (this.errorMessage.length > 0) {
              this.errorMessage = '';
            }
          })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)

      Column({ space: 6 }) {
        Text('密码')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
        TextInput({ text: this.passwordInput, placeholder: '请输入密码' })
          .type(InputType.Password)
          .showPasswordIcon(true)
          .width('100%')
          .height(48)
          .fontSize(15)
          .fontColor(this.colors.fg)
          .placeholderColor(this.colors.faint)
          .backgroundColor(this.colors.bg)
          .borderRadius(12)
          .border({ width: 1, color: this.colors.borderStrong })
          .padding({ left: 14, right: 14 })
          .onChange((val: string) => {
            this.passwordInput = val;
            if (this.errorMessage.length > 0) {
              this.errorMessage = '';
            }
          })
          .onSubmit(() => {
            this.handlePasswordSubmit();
          })
      }
      .width('100%')
      .alignItems(HorizontalAlign.Start)

      if (this.turnstileRequired) {
        Text('当前服务需验证身份，可点底部「使用访问令牌登录」')
          .fontSize(12)
          .fontColor(this.colors.warning)
          .lineHeight(18)
          .width('100%')
          .onClick(() => {
            this.openOptionsSheet(true);
          })
      }

      if (this.errorMessage.length > 0) {
        Row({ space: 8 }) {
          Circle()
            .width(6)
            .height(6)
            .fill(this.colors.danger)
            .margin({ top: 6 })
          Text(this.errorMessage)
            .fontSize(12.5)
            .fontColor(this.colors.danger)
            .lineHeight(18)
            .layoutWeight(1)
        }
        .width('100%')
        .alignItems(VerticalAlign.Top)
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .backgroundColor(this.colors.dangerSoft)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.danger })
      }

      Row({ space: 8 }) {
        if (this.submitting) {
          LoadingProgress()
            .width(18)
            .height(18)
            .color(this.colors.primaryFg)
        }
        Text(this.submitting ? '正在登录...' : '登录')
          .fontSize(15.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.canSubmitPassword() || this.submitting ? this.colors.primaryFg : this.colors.faint)
      }
      .width('100%')
      .height(48)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .borderRadius(12)
      .backgroundColor(this.canSubmitPassword() || this.submitting ? this.colors.primary : this.colors.skeleton)
      .opacity(this.submitting ? 0.82 : 1.0)
      .onClick(() => {
        if (this.canSubmitPassword()) {
          this.handlePasswordSubmit();
        }
      })
    }
    .width('100%')
    .padding(20)
    .backgroundColor(this.colors.surface)
    .borderRadius(20)
    .border({ width: 1, color: this.colors.border })
    .shadow({
      radius: 16,
      color: this.colors.shadowSoft,
      offsetX: 0,
      offsetY: 4
    })
  }

  @Builder
  OptionsSheetBuilder() {
    Scroll() {
      Column({ space: 18 }) {
        Row() {
          Text('服务与更多方式')
            .fontSize(17)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          Blank()
          Text('完成')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ left: 10, right: 4, top: 4, bottom: 4 })
            .onClick(() => {
              triggerLightTap();
              this.optionsSheetVisible = false;
            })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        // Section 1: Service Selection (no raw IP or ms latency)
        Column({ space: 10 }) {
          Row() {
            Text('选择服务')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
            Blank()
            Row({ space: 6 }) {
              Circle()
                .width(7)
                .height(7)
                .fill(this.getHealthDotColor())
              Text(this.getHealthLabel())
                .fontSize(12)
                .fontColor(this.colors.faint)
            }
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)

          Column({ space: 8 }) {
            ForEach(this.presets, (preset: ServerPreset) => {
              Row() {
                Text(this.getPresetLabel(preset))
                  .fontSize(14.5)
                  .fontWeight(this.isPresetSelected(preset) ? FontWeight.Medium : FontWeight.Regular)
                  .fontColor(this.colors.fg)
                  .layoutWeight(1)
                if (this.isPresetSelected(preset)) {
                  Text('✓')
                    .fontSize(15)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.colors.accent)
                }
              }
              .width('100%')
              .height(46)
              .padding({ left: 14, right: 14 })
              .borderRadius(12)
              .backgroundColor(this.isPresetSelected(preset) ? this.colors.accentSoft : this.colors.bg)
              .border({
                width: 1,
                color: this.isPresetSelected(preset) ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                this.selectPreset(preset);
              })
            }, (preset: ServerPreset) => preset.baseUrl)

            Row() {
              Text('自定义地址')
                .fontSize(14.5)
                .fontWeight(this.customServerExpanded ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.colors.fg)
                .layoutWeight(1)
              if (this.customServerExpanded) {
                Text('✓')
                  .fontSize(15)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.colors.accent)
              }
            }
            .width('100%')
            .height(46)
            .padding({ left: 14, right: 14 })
            .borderRadius(12)
            .backgroundColor(this.customServerExpanded ? this.colors.accentSoft : this.colors.bg)
            .border({
              width: 1,
              color: this.customServerExpanded ? this.colors.accent : this.colors.border
            })
            .onClick(() => {
              this.selectCustomServer();
            })
          }
          .width('100%')

          if (this.customServerExpanded) {
            Row({ space: 8 }) {
              TextInput({ text: this.serverUrl, placeholder: '请输入自定义服务地址' })
                .layoutWeight(1)
                .height(44)
                .fontSize(14)
                .fontColor(this.colors.fg)
                .placeholderColor(this.colors.faint)
                .backgroundColor(this.colors.bg)
                .borderRadius(10)
                .border({ width: 1, color: this.colors.borderStrong })
                .padding({ left: 12, right: 12 })
                .onChange((val: string) => {
                  this.serverUrl = val;
                })
                .onSubmit(() => {
                  this.probeServer(this.serverUrl);
                })

              Text('测试连接')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .padding({ left: 12, right: 12 })
                .height(44)
                .textAlign(TextAlign.Center)
                .backgroundColor(this.colors.bg)
                .borderRadius(10)
                .border({ width: 1, color: this.colors.borderStrong })
                .onClick(() => {
                  triggerLightTap();
                  this.probeServer(this.serverUrl);
                })
            }
            .width('100%')
          }
        }
        .width('100%')

        // Section 2: Collapsible Access Token Login
        Column({ space: 10 }) {
          Row() {
            Text('使用访问令牌登录')
              .fontSize(14.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .layoutWeight(1)
            Text(this.tokenSectionExpanded ? '收起 ▾' : '展开 ▸')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
          }
          .width('100%')
          .height(44)
          .padding({ left: 14, right: 14 })
          .borderRadius(12)
          .backgroundColor(this.colors.bg)
          .border({ width: 1, color: this.colors.border })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            triggerLightTap();
            this.tokenSectionExpanded = !this.tokenSectionExpanded;
          })

          if (this.tokenSectionExpanded) {
            Column({ space: 10 }) {
              Row() {
                Text('访问令牌')
                  .fontSize(12.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.muted)
                Blank()
                Text('粘贴')
                  .fontSize(12.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.accent)
                  .padding({ left: 10, right: 10, top: 4, bottom: 4 })
                  .borderRadius(6)
                  .backgroundColor(this.colors.accentSoft)
                  .onClick(() => {
                    this.handlePasteToken();
                  })
              }
              .width('100%')
              .alignItems(VerticalAlign.Center)

              TextArea({ text: this.tokenInput, placeholder: '粘贴访问令牌，仅保存在本机' })
                .width('100%')
                .height(88)
                .fontSize(13.5)
                .fontColor(this.colors.fg)
                .placeholderColor(this.colors.faint)
                .backgroundColor(this.colors.bg)
                .borderRadius(10)
                .border({ width: 1, color: this.colors.borderStrong })
                .padding(12)
                .onChange((val: string) => {
                  this.tokenInput = val;
                  if (this.tokenErrorMessage.length > 0) {
                    this.tokenErrorMessage = '';
                  }
                })

              if (this.tokenErrorMessage.length > 0) {
                Text(this.tokenErrorMessage)
                  .fontSize(12.5)
                  .fontColor(this.colors.danger)
                  .lineHeight(18)
                  .width('100%')
              }

              Row({ space: 8 }) {
                if (this.tokenSubmitting) {
                  LoadingProgress()
                    .width(16)
                    .height(16)
                    .color(this.colors.primaryFg)
                }
                Text(this.tokenSubmitting ? '正在验证...' : '验证并登录')
                  .fontSize(14.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.canSubmitToken() || this.tokenSubmitting ? this.colors.primaryFg : this.colors.faint)
              }
              .width('100%')
              .height(44)
              .justifyContent(FlexAlign.Center)
              .alignItems(VerticalAlign.Center)
              .borderRadius(10)
              .backgroundColor(this.canSubmitToken() || this.tokenSubmitting ? this.colors.primary : this.colors.skeleton)
              .onClick(() => {
                if (this.canSubmitToken()) {
                  this.handleTokenSubmit();
                }
              })
            }
            .width('100%')
            .padding(14)
            .backgroundColor(this.colors.surface)
            .borderRadius(12)
            .border({ width: 1, color: this.colors.border })
          }
        }
        .width('100%')
      }
      .width('100%')
      .padding({ left: 18, right: 18, top: 8, bottom: 28 })
    }
    .width('100%')
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  build() {
    Scroll() {
      Column({ space: 22 }) {
        // Brand Header
        Column({ space: 10 }) {
          this.BrandLogoBuilder()
          Text('从简')
            .fontSize(26)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .letterSpacing(0.6)
          Text('让复杂，从简。')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
          Text('懂思考、会执行、帮你交付成果的智能伙伴')
            .fontSize(12.5)
            .fontColor(this.colors.faint)
            .textAlign(TextAlign.Center)
            .padding({ left: 16, right: 16 })
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .margin({ top: 32, bottom: 6 })

        this.AuthCardBuilder()

        // Gentle bottom link for Service Switch / Access Token
        Text('当前服务：' + this.getCurrentServerName() + ' · 切换服务 / 更多方式')
          .fontSize(12.5)
          .fontColor(this.colors.faint)
          .textAlign(TextAlign.Center)
          .padding({ left: 12, right: 12, top: 10, bottom: 10 })
          .borderRadius(999)
          .onClick(() => {
            this.openOptionsSheet(false);
          })
      }
      .width('100%')
      .constraintSize({ maxWidth: 440 })
      .padding({
        left: 20,
        right: 20,
        top: this.topInsetVp + 20,
        bottom: this.getEffectiveBottomPadding()
      })
      .alignItems(HorizontalAlign.Center)
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
    .bindSheet(this.optionsSheetVisible, this.OptionsSheetBuilder(), this.buildOptionsSheetOptions())
  }
}
