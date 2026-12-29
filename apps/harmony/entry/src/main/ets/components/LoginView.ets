import { common, Want } from '@kit.AbilityKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { promptAction } from '@kit.ArkUI';
import {
  DEFAULT_SERVER_URL,
  defaultServerPresets,
  HealthResult,
  PublicConfig,
  ServerPreset,
  UserProfile
} from '../model/Models';
import { ClarvyStore, getSharedStore, PendingPkceState } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import { humanizeError, serverDisplayName } from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';
import {
  buildNativeAuthorizeUrl,
  generatePkcePair,
  NATIVE_AUTH_REDIRECT_URI,
  parseAuthCallbackUri,
  ParsedAuthCallback,
  PkcePair,
  setSecureRandomProvider
} from '../utils/PkceAuth';

function ensureLoginCsprng(): void {
  setSecureRandomProvider((count: number): Uint8Array => {
    const rand: cryptoFramework.Random = cryptoFramework.createRandom();
    const blob: cryptoFramework.DataBlob = rand.generateRandomSync(count);
    return blob.data;
  });
}

@Component
export struct LoginView {
  api: ClarvyApiClient = getSharedApiClient();
  store: ClarvyStore = getSharedStore();
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop topInsetVp: number = 0;
  @Prop bottomInsetVp: number = 0;
  @StorageProp('clarvy_keyboard_height_vp') keyboardHeightVp: number = 0;
  @StorageProp('clarvy_auth_callback_tick') @Watch('onAuthCallbackTick') authCallbackTick: number = 0;
  onLoginSuccess: (user: UserProfile, baseUrl: string) => void = () => {};

  @State presets: ServerPreset[] = defaultServerPresets();
  @State serverUrl: string = DEFAULT_SERVER_URL;
  @State customServerExpanded: boolean = false;
  @State healthState: string = 'idle'; // 'idle' | 'checking' | 'ok' | 'fail'

  @State emailInput: string = '';
  @State passwordInput: string = '';
  @State tokenInput: string = '';
  @State submitting: boolean = false;
  @State webAuthPending: boolean = false;
  @State awaitingBrowserAuth: boolean = false;
  @State pendingAuthorizeUrl: string = '';
  @State tokenSubmitting: boolean = false;
  @State errorMessage: string = '';
  @State errorNeedsWebAuth: boolean = false;
  @State tokenErrorMessage: string = '';

  @State devSheetVisible: boolean = false;
  @State tokenSectionExpanded: boolean = false;

  private healthSeq: number = 0;
  private logoTapTimes: number[] = [];
  private publicConfigCache: PublicConfig | null = null;

  aboutToAppear(): void {
    ensureLoginCsprng();
    const savedUrl: string = this.store.getBaseUrl();
    if (savedUrl.length > 0) {
      this.serverUrl = savedUrl;
    }
    this.customServerExpanded = !this.isPresetUrl(this.serverUrl);
    this.fetchPublicConfigSilent(this.serverUrl);
    this.consumePendingAuthCallback();
  }

  private fetchPublicConfigSilent(rawUrl: string): void {
    const target: string = this.api.normalizeOrigin(rawUrl);
    if (target.length === 0) {
      return;
    }
    this.api.fetchPublicConfig(target).then((res: ApiResult<PublicConfig>) => {
      if (res.ok && res.data !== null) {
        this.publicConfigCache = res.data;
      }
    }).catch(() => {});
  }

  onAuthCallbackTick(): void {
    if (this.authCallbackTick > 0) {
      this.consumePendingAuthCallback();
    }
  }

  private openExternalUrl(url: string): boolean {
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url
      };
      ctx.startAbility(want).catch((err: BusinessError) => {
        if (err.code !== 0) {
          promptAction.showToast({ message: '无法打开系统浏览器，请稍后重试', duration: 2000 });
        }
      });
      return true;
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统浏览器，请稍后重试', duration: 2000 });
      }
      return false;
    }
  }

  private handleWebAuthLaunch(): void {
    if (this.submitting || this.webAuthPending) {
      return;
    }
    const targetUrl: string = this.api.normalizeOrigin(this.serverUrl);
    if (targetUrl.length === 0) {
      this.errorMessage = '服务配置无效，请检查服务地址';
      return;
    }
    triggerConfirmTap();
    ensureLoginCsprng();
    this.errorMessage = '';
    this.errorNeedsWebAuth = false;
    const pkce: PkcePair = generatePkcePair(targetUrl);
    AppStorage.setOrCreate<string>('clarvy_pkce_state', pkce.state);
    AppStorage.setOrCreate<string>('clarvy_pkce_verifier', pkce.codeVerifier);
    AppStorage.setOrCreate<string>('clarvy_pkce_origin', targetUrl);
    this.store.savePendingPkce(pkce.state, pkce.codeVerifier, targetUrl).then((): void => {
      const authorizeUrl: string = buildNativeAuthorizeUrl(targetUrl, pkce);
      if (this.openExternalUrl(authorizeUrl)) {
        this.awaitingBrowserAuth = true;
        this.pendingAuthorizeUrl = authorizeUrl;
        promptAction.showToast({ message: '已在浏览器中打开网页安全登录，完成后将自动返回', duration: 2400 });
      }
    }).catch((): void => {
      const authorizeUrl: string = buildNativeAuthorizeUrl(targetUrl, pkce);
      if (this.openExternalUrl(authorizeUrl)) {
        this.awaitingBrowserAuth = true;
        this.pendingAuthorizeUrl = authorizeUrl;
        promptAction.showToast({ message: '已在浏览器中打开网页安全登录，完成后将自动返回', duration: 2400 });
      }
    });
  }

  private handleCancelBrowserAuth(): void {
    triggerLightTap();
    this.awaitingBrowserAuth = false;
    this.pendingAuthorizeUrl = '';
    AppStorage.setOrCreate<string>('clarvy_pkce_state', '');
    AppStorage.setOrCreate<string>('clarvy_pkce_verifier', '');
    AppStorage.setOrCreate<string>('clarvy_pkce_origin', '');
    this.store.clearPendingPkce().catch(() => {});
  }

  private handleOpenWebRegisterOrReset(mode: string): void {
    const targetUrl: string = this.api.normalizeOrigin(this.serverUrl);
    if (targetUrl.length === 0) {
      this.errorMessage = '服务配置无效，请检查服务地址';
      return;
    }
    triggerLightTap();
    if (mode === 'register') {
      this.handleWebAuthLaunch();
      return;
    }
    this.openExternalUrl(targetUrl + '/');
  }

  private async consumePendingAuthCallback(): Promise<void> {
    const rawUri: string | undefined = AppStorage.get<string>('clarvy_auth_callback_uri');
    if (rawUri === undefined || rawUri.trim().length === 0) {
      return;
    }
    AppStorage.setOrCreate<string>('clarvy_auth_callback_uri', '');
    this.awaitingBrowserAuth = false;
    this.pendingAuthorizeUrl = '';
    const parsed: ParsedAuthCallback = parseAuthCallbackUri(rawUri);
    if (!parsed.ok) {
      this.errorMessage = '网页登录回调参数无效，请重新尝试网页登录';
      return;
    }
    const memState: string | undefined = AppStorage.get<string>('clarvy_pkce_state');
    const memVerifier: string | undefined = AppStorage.get<string>('clarvy_pkce_verifier');
    const memOrigin: string | undefined = AppStorage.get<string>('clarvy_pkce_origin');
    let expectedState: string = memState !== undefined ? memState : '';
    let codeVerifier: string = memVerifier !== undefined ? memVerifier : '';
    let savedOrigin: string = memOrigin !== undefined ? memOrigin : '';
    AppStorage.setOrCreate<string>('clarvy_pkce_state', '');
    AppStorage.setOrCreate<string>('clarvy_pkce_verifier', '');
    AppStorage.setOrCreate<string>('clarvy_pkce_origin', '');

    if (expectedState.length === 0 || codeVerifier.length === 0) {
      const persisted: PendingPkceState | null = await this.store.consumePendingPkce();
      if (persisted !== null) {
        expectedState = persisted.state;
        codeVerifier = persisted.codeVerifier;
        savedOrigin = persisted.origin;
      }
    } else {
      this.store.clearPendingPkce().catch(() => {});
    }

    if (expectedState.length === 0 || parsed.state !== expectedState) {
      this.errorMessage = '登录会话已过期或状态不匹配，请重新发起网页登录';
      return;
    }
    if (parsed.isError) {
      this.errorMessage = parsed.error === 'access_denied'
        ? '你已取消网页授权登录'
        : '网页登录未完成，请重试';
      return;
    }
    if (codeVerifier.length < 32) {
      this.errorMessage = '本地授权校验信息已失效，请重新发起网页登录';
      return;
    }
    const originCandidate: string = savedOrigin.length > 0
      ? savedOrigin
      : this.api.normalizeOrigin(this.serverUrl);
    if (parsed.profileHint.length > 0) {
      const normalizedHint: string = this.api.normalizeOrigin(parsed.profileHint);
      if (normalizedHint.length > 0 && normalizedHint !== originCandidate) {
        this.errorMessage = '网页授权实例与当前服务不一致，请重试';
        return;
      }
    }
    this.webAuthPending = true;
    this.errorMessage = '';
    this.errorNeedsWebAuth = false;
    this.api.exchangeOAuthCode(originCandidate, parsed.code, codeVerifier, NATIVE_AUTH_REDIRECT_URI)
      .then((res: ApiResult<UserProfile>) => {
        this.webAuthPending = false;
        if (res.ok && res.data !== null) {
          this.onLoginSuccess(res.data, originCandidate);
        } else {
          this.errorMessage = this.formatLoginError(res.errorCode, res.errorMessage, res.statusCode);
        }
      })
      .catch((err: Object) => {
        this.webAuthPending = false;
        const e: BusinessError = err as BusinessError;
        const rawMsg: string = e.message !== undefined ? e.message : '';
        this.errorMessage = humanizeError(0, '', rawMsg);
      });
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

  private selectPreset(preset: ServerPreset): void {
    triggerLightTap();
    this.customServerExpanded = false;
    this.serverUrl = preset.baseUrl;
    this.errorMessage = '';
    this.tokenErrorMessage = '';
    this.probeServer(preset.baseUrl);
    this.fetchPublicConfigSilent(preset.baseUrl);
  }

  private selectCustomServer(): void {
    triggerLightTap();
    this.customServerExpanded = true;
    this.errorMessage = '';
    this.tokenErrorMessage = '';
  }

  private handleLogoTap(): void {
    const now: number = Date.now();
    const recent: number[] = [];
    for (let i: number = 0; i < this.logoTapTimes.length; i++) {
      if (now - this.logoTapTimes[i] <= 1500) {
        recent.push(this.logoTapTimes[i]);
      }
    }
    recent.push(now);
    if (recent.length >= 5) {
      this.logoTapTimes = [];
      this.openDevSheet();
    } else {
      this.logoTapTimes = recent;
    }
  }

  private openDevSheet(): void {
    triggerConfirmTap();
    this.tokenErrorMessage = '';
    this.devSheetVisible = true;
    this.probeServer(this.serverUrl);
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
    const upper: string = code.trim().toUpperCase();
    if (upper === 'INVALID_CREDENTIALS' || upper === 'WRONG_PASSWORD' || upper === 'LOGIN_FAILED') {
      return '账号或密码有误，请核对后重试';
    }
    if (
      upper === 'TURNSTILE_FAILED' ||
      upper === 'TURNSTILE_REQUIRED' ||
      upper === 'CAPTCHA_REQUIRED' ||
      upper === 'VERIFICATION_REQUIRED'
    ) {
      return '请在网页端完成安全验证后重试';
    }
    if (upper === 'EMAIL_NOT_VERIFIED') {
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
      this.errorMessage = '服务配置无效，请稍后重试';
      return;
    }
    const email: string = this.emailInput.trim();
    const password: string = this.passwordInput;
    if (email.length === 0 || password.length === 0) {
      this.errorMessage = '请填写邮箱地址与密码';
      return;
    }
    triggerConfirmTap();
    this.submitting = true;
    this.errorMessage = '';
    this.errorNeedsWebAuth = false;
    this.api.loginWithPassword(targetUrl, email, password).then((res: ApiResult<UserProfile>) => {
      this.submitting = false;
      if (res.ok && res.data !== null) {
        this.onLoginSuccess(res.data, targetUrl);
      } else {
        const upperCode: string = res.errorCode.trim().toUpperCase();
        const lowerMsg: string = res.errorMessage.toLowerCase();
        this.errorNeedsWebAuth = (
          upperCode === 'TURNSTILE_FAILED' ||
          upperCode === 'TURNSTILE_REQUIRED' ||
          upperCode === 'CAPTCHA_REQUIRED' ||
          upperCode === 'VERIFICATION_REQUIRED' ||
          lowerMsg.indexOf('turnstile') >= 0 ||
          lowerMsg.indexOf('captcha') >= 0
        );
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
        this.devSheetVisible = false;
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

  private buildDevSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.devSheetVisible = false;
      }
    };
    return opts;
  }

  private getEffectiveBottomPadding(): number {
    return (this.keyboardHeightVp > 0 ? this.keyboardHeightVp : this.bottomInsetVp) + 28;
  }

  @Builder
  BrandLogoBuilder() {
    Stack({ alignContent: Alignment.Center }) {
      Image($r('app.media.ic_brand_mark'))
        .width(64)
        .height(64)
        .objectFit(ImageFit.Contain)
        .borderRadius(17)
        .shadow({
          radius: 18,
          color: this.colors.shadowPop,
          offsetX: 0,
          offsetY: 6
        })
    }
    .width(64)
    .height(64)
    .onClick(() => {
      this.handleLogoTap();
    })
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

      if (this.errorMessage.length > 0) {
        Column({ space: 8 }) {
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

          Row({ space: 8 }) {
            if (this.errorNeedsWebAuth) {
              Text('前往网页安全登录 →')
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
                .padding({ left: 10, right: 10, top: 5, bottom: 5 })
                .backgroundColor(this.colors.surface)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.accent })
                .onClick(() => {
                  this.handleWebAuthLaunch();
                })
            }
            Text('切换服务器')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
              .padding({ left: 10, right: 10, top: 5, bottom: 5 })
              .backgroundColor(this.colors.surface)
              .borderRadius(8)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                this.openDevSheet();
              })
          }
          .width('100%')
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .backgroundColor(this.colors.dangerSoft)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.danger })
      }

      if (this.awaitingBrowserAuth && !this.webAuthPending) {
        Column({ space: 10 }) {
          Row({ space: 8 }) {
            LoadingProgress()
              .width(16)
              .height(16)
              .color(this.colors.accent)
            Column({ space: 2 }) {
              Text('正在等待浏览器完成登录…')
                .fontSize(13)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
              Text('完成授权后将自动返回从简；若未拉起请重新打开')
                .fontSize(12)
                .fontColor(this.colors.muted)
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .alignItems(VerticalAlign.Center)

          Row({ space: 8 }) {
            Text('重新打开浏览器')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.accent)
              .padding({ left: 10, right: 10, top: 6, bottom: 6 })
              .backgroundColor(this.colors.surface)
              .borderRadius(8)
              .border({ width: 1, color: this.colors.accent })
              .onClick(() => {
                if (this.pendingAuthorizeUrl.length > 0) {
                  triggerLightTap();
                  this.openExternalUrl(this.pendingAuthorizeUrl);
                } else {
                  this.handleWebAuthLaunch();
                }
              })
            Text('取消')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.muted)
              .padding({ left: 10, right: 10, top: 6, bottom: 6 })
              .backgroundColor(this.colors.surface)
              .borderRadius(8)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                this.handleCancelBrowserAuth();
              })
          }
          .width('100%')
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.accent })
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

      Row({ space: 8 }) {
        if (this.webAuthPending) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
        } else {
          Image($r('app.media.ic_nav_external'))
            .width(15)
            .height(15)
            .fillColor(this.colors.fg)
        }
        Text(this.webAuthPending ? '正在完成网页授权...' : '使用网页安全登录')
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
      }
      .width('100%')
      .height(44)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .borderRadius(12)
      .backgroundColor(this.colors.bg)
      .border({ width: 1, color: this.colors.borderStrong })
      .opacity(this.webAuthPending ? 0.72 : 1.0)
      .onClick(() => {
        this.handleWebAuthLaunch();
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
  DevOptionsSheetBuilder() {
    Scroll() {
      Column({ space: 18 }) {
        Row() {
          Text('切换服务器与高级选项')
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
              this.devSheetVisible = false;
            })
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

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
                  Image($r('app.media.ic_nav_check'))
                    .width(18)
                    .height(18)
                    .fillColor(this.colors.accent)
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
                Image($r('app.media.ic_nav_check'))
                  .width(18)
                  .height(18)
                  .fillColor(this.colors.accent)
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

        Column({ space: 10 }) {
          Row() {
            Text('使用访问令牌登录')
              .fontSize(14.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .layoutWeight(1)
            Image(this.tokenSectionExpanded
              ? $r('app.media.ic_nav_chevron_down')
              : $r('app.media.ic_nav_chevron_right'))
              .width(16)
              .height(16)
              .fillColor(this.colors.faint)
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
      Column({ space: 24 }) {
        // Minimal Consumer Brand Header (tap Logo 5x within 1.5s for hidden developer options)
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
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .margin({ top: 44, bottom: 8 })

        this.AuthCardBuilder()

        Row({ space: 14 }) {
          Text('注册账号')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .padding({ left: 6, right: 6, top: 4, bottom: 4 })
            .onClick(() => {
              this.handleOpenWebRegisterOrReset('register');
            })
          Text('·')
            .fontSize(13)
            .fontColor(this.colors.faint)
          Text('找回密码')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
            .padding({ left: 6, right: 6, top: 4, bottom: 4 })
            .onClick(() => {
              this.handleOpenWebRegisterOrReset('reset');
            })
          Text('·')
            .fontSize(13)
            .fontColor(this.colors.faint)
          Text('切换服务器')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
            .padding({ left: 6, right: 6, top: 4, bottom: 4 })
            .onClick(() => {
              this.openDevSheet();
            })
        }
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)

        Text('当前服务：' + serverDisplayName(this.serverUrl))
          .fontSize(12)
          .fontColor(this.colors.faint)
          .textAlign(TextAlign.Center)
          .padding({ top: 2, bottom: 4 })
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
    .bindSheet(this.devSheetVisible, this.DevOptionsSheetBuilder(), this.buildDevSheetOptions())
  }
}
