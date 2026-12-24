package com.clarvy.android.notify;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;

import com.clarvy.android.MainActivity;
import com.clarvy.android.R;

/**
 * Pure Android Platform API 24-35 local system notification helper.
 * Sends background completion and pending approval notifications with click-to-jump-to-session.
 */
public final class LocalNotifier {

    public static final String EXTRA_SESSION_ID = "clarvy_notify_session_id";
    public static final String EXTRA_OPEN_REMINDERS = "clarvy_notify_open_reminders";

    private static final String CHANNEL_REPLY = "clarvy_reply_done";
    private static final String CHANNEL_APPROVAL = "clarvy_approval_needed";

    private static final int BASE_ID_REPLY = 4100;
    private static final int BASE_ID_APPROVAL = 4200;

    private LocalNotifier() {
    }

    public static void ensureChannels(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < 26) {
            return;
        }
        Api26Channels.create(ctx.getApplicationContext());
    }

    public static boolean canPostNotifications(Context ctx) {
        if (ctx == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= 33) {
            if (ctx.checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                    != PackageManager.PERMISSION_GRANTED) {
                return false;
            }
        }
        return true;
    }

    public static void notifyTurnCompleted(Context ctx, String sessionId, String sessionTitle, String previewText) {
        if (!canPostNotifications(ctx)) {
            return;
        }
        ensureChannels(ctx);
        String title = (sessionTitle != null && !sessionTitle.trim().isEmpty())
                ? sessionTitle.trim()
                : "从简已完成回复";
        String body = (previewText != null && !previewText.trim().isEmpty())
                ? compactPreview(previewText, 120)
                : "回复已生成，点按回到对话查看详情。";
        int notifId = BASE_ID_REPLY + Math.abs((sessionId != null ? sessionId.hashCode() : 0) % 90);
        postNotification(ctx, CHANNEL_REPLY, notifId, title, body, sessionId, false);
    }

    public static void notifyApprovalNeeded(Context ctx, String sessionId, String sessionTitle, String summary) {
        if (!canPostNotifications(ctx)) {
            return;
        }
        ensureChannels(ctx);
        String title = (sessionTitle != null && !sessionTitle.trim().isEmpty())
                ? ("待你确认 · " + sessionTitle.trim())
                : "有操作等待你确认";
        String body = (summary != null && !summary.trim().isEmpty())
                ? compactPreview(summary, 120)
                : "请回到从简确认是否允许继续执行。";
        int notifId = BASE_ID_APPROVAL + Math.abs((sessionId != null ? sessionId.hashCode() : 0) % 90);
        postNotification(ctx, CHANNEL_APPROVAL, notifId, title, body, sessionId, false);
    }

    public static void cancelForSession(Context ctx, String sessionId) {
        if (ctx == null || sessionId == null || sessionId.isEmpty()) {
            return;
        }
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) {
                return;
            }
            int hash = Math.abs(sessionId.hashCode() % 90);
            nm.cancel(BASE_ID_REPLY + hash);
            nm.cancel(BASE_ID_APPROVAL + hash);
        } catch (Exception ignored) {
        }
    }

    @SuppressWarnings("deprecation")
    private static void postNotification(Context ctx,
                                         String channelId,
                                         int notifId,
                                         String title,
                                         String body,
                                         String sessionId,
                                         boolean openReminders) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) {
                return;
            }
            Intent intent = new Intent(ctx, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            if (sessionId != null && !sessionId.isEmpty()) {
                intent.putExtra(EXTRA_SESSION_ID, sessionId);
            }
            if (openReminders) {
                intent.putExtra(EXTRA_OPEN_REMINDERS, true);
            }
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pi = PendingIntent.getActivity(ctx, notifId, intent, flags);

            Notification.Builder builder;
            if (Build.VERSION.SDK_INT >= 26) {
                builder = Api26Channels.builder(ctx, channelId);
            } else {
                builder = new Notification.Builder(ctx);
                if (CHANNEL_APPROVAL.equals(channelId)) {
                    builder.setPriority(Notification.PRIORITY_HIGH);
                }
            }
            builder.setSmallIcon(R.drawable.ic_clarvy_launcher)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setWhen(System.currentTimeMillis());

            nm.notify(notifId, builder.build());
        } catch (Exception ignored) {
        }
    }

    private static String compactPreview(String raw, int maxLen) {
        if (raw == null || raw.length() == 0) {
            return "";
        }
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), maxLen + 2));
        boolean prevSpace = true;
        int len = raw.length();
        for (int i = 0; i < len; i++) {
            char c = raw.charAt(i);
            if (Character.isWhitespace(c)) {
                if (!prevSpace) {
                    sb.append(' ');
                    prevSpace = true;
                }
            } else {
                sb.append(c);
                prevSpace = false;
                if (sb.length() > maxLen) {
                    break;
                }
            }
        }
        int outLen = sb.length();
        while (outLen > 0 && sb.charAt(outLen - 1) == ' ') {
            outLen--;
        }
        if (outLen <= maxLen) {
            return sb.substring(0, outLen);
        }
        return sb.substring(0, maxLen) + "…";
    }

    private static final class Api26Channels {
        static void create(Context appCtx) {
            try {
                NotificationManager nm = (NotificationManager) appCtx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm == null) {
                    return;
                }
                NotificationChannel reply = new NotificationChannel(
                        CHANNEL_REPLY,
                        "对话回复完成",
                        NotificationManager.IMPORTANCE_DEFAULT);
                reply.setDescription("在后台等待时，从简完成回复后提醒你");
                nm.createNotificationChannel(reply);

                NotificationChannel approval = new NotificationChannel(
                        CHANNEL_APPROVAL,
                        "待确认与审批",
                        NotificationManager.IMPORTANCE_HIGH);
                approval.setDescription("有重要操作或提问等待你确认时立刻提醒");
                nm.createNotificationChannel(approval);
            } catch (Exception ignored) {
            }
        }

        static Notification.Builder builder(Context ctx, String channelId) {
            return new Notification.Builder(ctx, channelId);
        }
    }
}
