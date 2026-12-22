import { vibrator } from '@kit.SensorServiceKit';
import { BusinessError } from '@kit.BasicServicesKit';

let hapticsEnabled: boolean = true;

function triggerDuration(durationMs: number): void {
  if (!hapticsEnabled) {
    return;
  }
  try {
    const effect: vibrator.VibrateEffect = {
      type: 'time',
      duration: durationMs
    };
    const attr: vibrator.VibrateAttribute = {
      id: 0,
      usage: 'touch'
    };
    vibrator.startVibration(effect, attr).catch((_err: BusinessError): void => {
      // Safe fallback when emulator or device has no haptic motor
    });
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    if (e.code !== 0) {
      // Safe fallback when vibration service is unavailable
    }
  }
}

export function setHapticsEnabled(enabled: boolean): void {
  hapticsEnabled = enabled;
}

export function isHapticsEnabled(): boolean {
  return hapticsEnabled;
}

export function triggerLightTap(): void {
  triggerDuration(10);
}

export function triggerConfirmTap(): void {
  triggerDuration(18);
}
