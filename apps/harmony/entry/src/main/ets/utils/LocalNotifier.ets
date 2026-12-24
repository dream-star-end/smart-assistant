import { common, Want, wantAgent, WantAgent } from '@kit.AbilityKit';
import { notificationManager } from '@kit.NotificationKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN: number = 0x0000;
const TAG: string = 'ClarvyLocalNotifier';
const BUNDLE_NAME: string = 'com.clarvy.harmony';
const ABILITY_NAME: string = 'EntryAbility';

let permissionRequested: boolean = false;
const activeNotificationIds: Map<number, boolean> = new Map<number, boolean>();

function computeNotificationId(sessionId: string, kind: string): number {
  const base: number = kind === 'permission' ? 4200 : 4100;
  if (sessionId.length === 0) {
    return base;
  }
  let hash: number = 0;
  for (let i: number = 0; i < sessionId.length; i++) {
    hash = ((hash * 31) + sessionId.charCodeAt(i)) & 0x7fffffff;
  }
  return base + (hash % 90);
}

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

export function cancelSessionNotifications(sessionId: string): void {
  if (sessionId.length === 0) {
    return;
  }
  const ids: number[] = [
    computeNotificationId(sessionId, 'reply'),
    computeNotificationId(sessionId, 'permission')
  ];
  for (let i: number = 0; i < ids.length; i++) {
    const id: number = ids[i];
    activeNotificationIds.delete(id);
    try {
      notificationManager.cancel(id).catch((_err: BusinessError) => {});
    } catch (_err) {
      // Ignore cancel errors
    }
  }
}

export function cancelAllClarvyNotifications(): void {
  const ids: number[] = [];
  activeNotificationIds.forEach((_v: boolean, id: number) => {
    ids.push(id);
  });
  activeNotificationIds.clear();
  for (let i: number = 0; i < ids.length; i++) {
    try {
      notificationManager.cancel(ids[i]).catch((_err: BusinessError) => {});
    } catch (_err) {
      // Ignore cancel errors
    }
  }
  try {
    notificationManager.cancelAll().catch((_err: BusinessError) => {});
  } catch (_err) {
    // Ignore cancelAll errors
  }
}

function buildLaunchWantAgent(sessionId: string, requestCode: number): Promise<WantAgent | null> {
  try {
    const params: Record<string, Object> = {};
    if (sessionId.length > 0) {
      params['clarvy_notify_session_id'] = sessionId;
    }
    const targetWant: Want = {
      bundleName: BUNDLE_NAME,
      abilityName: ABILITY_NAME,
      parameters: params
    };
    const info: wantAgent.WantAgentInfo = {
      wants: [targetWant],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: requestCode,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    };
    return wantAgent.getWantAgent(info).then((agent: WantAgent): WantAgent | null => {
      return agent;
    }).catch((err: BusinessError): WantAgent | null => {
      hilog.warn(DOMAIN, TAG, 'getWantAgent failed: %{public}s', err.message);
      return null;
    });
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    hilog.warn(DOMAIN, TAG, 'buildLaunchWantAgent threw: %{public}s', e.message);
    return Promise.resolve(null);
  }
}

export function publishBackgroundNotice(
  title: string,
  body: string,
  sessionId: string = '',
  kind: string = 'reply'
): void {
  const cleanTitle: string = title.trim().length > 0 ? title.trim() : '从简';
  const cleanBody: string = body.trim().length > 0 ? body.trim() : '有新的对话动态';
  const noticeId: number = computeNotificationId(sessionId, kind);
  activeNotificationIds.set(noticeId, true);

  buildLaunchWantAgent(sessionId, noticeId).then((agent: WantAgent | null) => {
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
        id: noticeId,
        content: content,
        notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION
      };
      if (agent !== null) {
        req.wantAgent = agent;
      }
      notificationManager.publish(req).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'publish notification failed: %{public}s', err.message);
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      hilog.warn(DOMAIN, TAG, 'publishBackgroundNotice threw: %{public}s', e.message);
    }
  }).catch(() => {});
}
