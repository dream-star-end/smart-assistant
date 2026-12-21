import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { UIContext, window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyEntryAbility';

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;
  private currentSystemDark: boolean = false;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onCreate');
    this.syncColorMode(this.context.config.colorMode);
    AppStorage.setOrCreate<number>('clarvy_top_inset_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_bottom_inset_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_keyboard_height_vp', 0);
    AppStorage.setOrCreate<number>('clarvy_foreground_tick', 0);
  }

  onForeground(): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onForeground');
    AppStorage.setOrCreate<number>('clarvy_foreground_tick', Date.now());
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, 'EntryAbility onBackground');
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    this.syncColorMode(newConfig.colorMode);
    this.updateSystemBarForTheme(this.currentSystemDark);
  }

  private syncColorMode(colorMode: ConfigurationConstant.ColorMode | undefined): void {
    const isDark: boolean = colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    this.currentSystemDark = isDark;
    AppStorage.setOrCreate<boolean>('clarvy_system_dark', isDark);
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
        this.updateSystemBarForTheme(this.currentSystemDark);
        win.setWindowLayoutFullScreen(true).then((): void => {
          this.applyAvoidAreas(win);
          this.updateSystemBarForTheme(this.currentSystemDark);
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
