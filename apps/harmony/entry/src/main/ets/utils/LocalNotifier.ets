import { common } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyLocalNotifier';

let nextNotificationId: number = 1001;
let permissionRequested: boolean = false;

export function ensureNotificationPermission(context: common.UIAbilityContext): void {
  if (permissionRequested) {
    return;
  }
  permissionRequested = true;
  try {
    notificationManager.isNotificationEnabled().then((enabled: boolean) => {
      if (!enabled) {
        notificationManager.requestEnableNotification(context).catch((err: BusinessError) => {
          hilog.warn(DOMAIN, TAG, 'requestEnableNotification declined: %{public}s', err.message);
        });
      }
    }).catch((err: BusinessError) => {
      hilog.warn(DOMAIN, TAG, 'isNotificationEnabled failed: %{public}s', err.message);
    });
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    hilog.warn(DOMAIN, TAG, 'ensureNotificationPermission threw: %{public}s', e.message);
  }
}

export function publishBackgroundNotice(title: string, body: string): void {
  const cleanTitle: string = title.trim().length > 0 ? title.trim() : '从简';
  const cleanBody: string = body.trim().length > 0 ? body.trim() : '有新的对话动态';
  try {
    const contentNormal: notificationManager.NotificationBasicContent = {
      title: cleanTitle,
      text: cleanBody
    };
    const content: notificationManager.NotificationContent = {
      notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
      normal: contentNormal
    };
    const req: notificationManager.NotificationRequest = {
      id: nextNotificationId++,
      content: content,
      notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION
    };
    notificationManager.publish(req).catch((err: BusinessError) => {
      hilog.warn(DOMAIN, TAG, 'publish notification failed: %{public}s', err.message);
    });
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    hilog.warn(DOMAIN, TAG, 'publishBackgroundNotice threw: %{public}s', e.message);
  }
}
