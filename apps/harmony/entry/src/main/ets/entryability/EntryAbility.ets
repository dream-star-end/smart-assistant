import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { UIContext, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { getSharedStore } from '../storage/ClarvyStore';
import { cancelAllClarvyNotifications } from '../utils/LocalNotifier';
import { setSecureRandomProvider } from '../utils/PkceAuth';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyEntryAbility';

function registerPlatformCsprng(): void {
  setSecureRandomProvider((count: number): Uint8Array => {
    const rand: cryptoFramework.Random = cryptoFramework.createRandom();
    const blob: cryptoFramework.DataBlob = rand.generateRandomSync(count);
    return blob.data;
  });
}

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private currentSystemDark: boolean = false;

  private readSavedThemeModeSync(): string {
    try {
      const opts: preferences.Options = { name: 'clarvy_store_v1' };
      const prefs: preferences.Preferences = preferences.getPreferencesSync(this.context, opts);
      const raw: preferences.ValueType = prefs.getSync('theme_mode', 'system');
      if (typeof raw === 'string' && (raw === 'light' || raw === 'dark' || raw === 'system')) {
        return raw;
      }
    } catch (_err) {
      // Fallback to system theme
    }
    return 'system';
  }

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onCreate');
    registerPlatformCsprng();
    const initialThemeMode: string = this.readSavedThemeModeSync();
    AppStorage.setOrCreate<string>('clarvy_theme_mode', initialThemeMode);
    this.syncColorMode(this.context.config.colorMode);
    AppStorage.setOrCreate<number>('clarvy_top_inset_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_keyboard_height_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_foreground_tick', 0);
    AppStorage.setOrCreate<boolean>('clarvy_in_background', false);
    AppStorage.setOrCreate<string>('clarvy_auth_callback_uri', '');
    AppStorage.setOrCreate<number>('clarvy_auth_callback_tick', 0);
    AppStorage.setOrCreate<string>('clarvy_open_session_id', '');
    AppStorage.setOrCreate<number>('clarvy_open_session_tick', 0);
    this.captureIncomingWant(want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onNewWant');
    AppStorage.setOrCreate<boolean>('clarvy_in_background', false);
    AppStorage.setOrCreate<number>('clarvy_foreground_tick', Date.now());
    this.captureIncomingWant(want);
  }

  private captureIncomingWant(want: Want | undefined): void {
    if (want === undefined || want === null) {
      return;
    }
    if (want.parameters !== undefined && want.parameters !== null) {
      const params: Record<string, Object> = want.parameters as Record<string, Object>;
      const notifySidObj: Object | undefined = params['clarvy_notify_session_id'];
      if (notifySidObj !== undefined && typeof notifySidObj === 'string') {
        const sid: string = notifySidObj.trim();
        if (sid.length > 0) {
          hilog.info(DOMAIN, TAG, 'Captured notification target session');
          AppStorage.setOrCreate<string>('clarvy_open_session_id', sid);
          AppStorage.setOrCreate<number>('clarvy_open_session_tick', Date.now());
        }
      }
    }
    const rawUri: string = want.uri !== undefined && want.uri !== null ? want.uri.trim() : '';
    if (rawUri.length === 0) {
      return;
    }
    if (rawUri.startsWith('openclaude://auth/callback')) {
      hilog.info(DOMAIN, TAG, 'Captured auth callback deep link');
      AppStorage.setOrCreate<string>('clarvy_auth_callback_uri', rawUri);
      AppStorage.setOrCreate<number>('clarvy_auth_callback_tick', Date.now());
    }
  }

  onForeground(): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onForeground');
    AppStorage.setOrCreate<boolean>('clarvy_in_background', false);
    AppStorage.setOrCreate<number>('clarvy_foreground_tick', Date.now());
    cancelAllClarvyNotifications();
    this.updateSystemBarForTheme(this.resolveEffectiveDark());
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onBackground');
    AppStorage.setOrCreate<boolean>('clarvy_in_background', true);
    getSharedStore().flushScheduledMessages();
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    this.syncColorMode(newConfig.colorMode);
    this.updateSystemBarForTheme(this.resolveEffectiveDark());
  }

  private resolveEffectiveDark(): boolean {
    const mode: string | undefined = AppStorage.get<string>('clarvy_theme_mode');
    if (mode === 'dark') {
      return true;
    }
    if (mode === 'light') {
      return false;
    }
    return this.currentSystemDark;
  }

  private syncColorMode(colorMode: ConfigurationConstant.ColorMode | undefined): void {
    const isDark: boolean = colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    this.currentSystemDark = isDark;
    AppStorage.setOrCreate<boolean>('clarvy_system_dark', isDark);
    AppStorage.setOrCreate<boolean>('clarvy_effective_dark', this.resolveEffectiveDark());
  }

  private updateSystemBarForTheme(isDark: boolean): void {
    if (this.mainWindow === null) {
      return;
    }
    try {
      const props: window.SystemBarProperties = {
        statusBarColor: '#00000000',
        navigationBarColor: '#00000000',
        statusBarContentColor: isDark ? '#F5F5F4' : '#1A1A1A',
        navigationBarContentColor: isDark ? '#F5F5F4' : '#1A1A1A'
      };
      this.mainWindow.setWindowSystemBarProperties(props).catch((err: BusinessError): void => {
        hilog.warn(DOMAIN, TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'updateSystemBarForTheme threw: %{public}s', e.message);
    }
  }

  private applyAvoidAreas(win: window.Window): void {
    try {
      const uiContext: UIContext = win.getUIContext();
      const sysArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const navArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const kbArea: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_KEYBOARD);
      const topVp: number = uiContext.px2vp(sysArea.topRect.height);
      const bottomVp: number = uiContext.px2vp(navArea.bottomRect.height);
      const kbVp: number = uiContext.px2vp(kbArea.bottomRect.height);
      AppStorage.setOrCreate<number>('clarvy_top_inset_vp', topVp >= 0 ? topVp : 0);
      AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', bottomVp >= 0 ? bottomVp : 0);
      AppStorage.setOrCreate<number>('clarvy_keyboard_height_vp', kbVp >= 0 ? kbVp : 0);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'Read avoid area failed: %{public}s', e.message);
      AppStorage.setOrCreate<number>('clarvy_top_inset_vp', 0);
      AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', 0);
      AppStorage.setOrCreate<number>('clarvy_keyboard_height_vp', 0);
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onWindowStageCreate');
    windowStage.loadContent('pages/Index', (err: BusinessError): void => {
      if (err && err.code !== 0) {
        hilog.error(DOMAIN, TAG, 'Failed to load pages/Index: %{public}s', err.message);
        return;
      }
      try {
        const win: window.Window = windowStage.getMainWindowSync();
        this.mainWindow = win;
        this.updateSystemBarForTheme(this.resolveEffectiveDark());
        win.setWindowLayoutFullScreen(true).then((): void => {
          this.applyAvoidAreas(win);
          this.updateSystemBarForTheme(this.resolveEffectiveDark());
        }).catch((fsErr: BusinessError): void => {
          hilog.warn(DOMAIN, TAG, 'setWindowLayoutFullScreen failed: %{public}s', fsErr.message);
          AppStorage.setOrCreate<number>('clarvy_top_inset_vp', 0);
          AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', 0);
        });
        win.on('avoidAreaChange', (data: window.AvoidAreaOptions): void => {
          try {
            const uiContext: UIContext = win.getUIContext();
            if (data.type === window.AvoidAreaType.TYPE_SYSTEM) {
              const topVp: number = uiContext.px2vp(data.area.topRect.height);
              AppStorage.setOrCreate<number>('clarvy_top_inset_vp', topVp >= 0 ? topVp : 0);
            } else if (data.type === window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR) {
              const bottomVp: number = uiContext.px2vp(data.area.bottomRect.height);
              AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', bottomVp >= 0 ? bottomVp : 0);
            } else if (data.type === window.AvoidAreaType.TYPE_KEYBOARD) {
              const kbVp: number = uiContext.px2vp(data.area.bottomRect.height);
              AppStorage.setOrCreate<number>('clarvy_keyboard_height_vp', kbVp >= 0 ? kbVp : 0);
            }
          } catch (cbErr) {
            const e: BusinessError = cbErr as BusinessError;
            hilog.warn(DOMAIN, TAG, 'avoidAreaChange failed: %{public}s', e.message);
          }
        });
      } catch (winErr) {
        const e: BusinessError = winErr as BusinessError;
        hilog.warn(DOMAIN, TAG, 'Main window init fallback: %{public}s', e.message);
        AppStorage.setOrCreate<number>('clarvy_top_inset_vp', 0);
        AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', 0);
      }
    });
  }

  onWindowStageDestroy(): void {
    getSharedStore().flushScheduledMessages();
    if (this.mainWindow !== null) {
      try {
        this.mainWindow.off('avoidAreaChange');
      } catch (err) {
        const e: BusinessError = err as BusinessError;
        hilog.warn(DOMAIN, TAG, 'off avoidAreaChange failed: %{public}s', e.message);
      }
      this.mainWindow = null;
    }
  }
}
