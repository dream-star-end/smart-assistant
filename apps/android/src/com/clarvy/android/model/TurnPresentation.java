package com.clarvy.android.model;

import java.util.Locale;

/** Presentation only. A client message id never authorizes replay. */
public final class TurnPresentation {
    private static final String IDLE = "IDLE_RECOVERY_PENDING:";
    private TurnPresentation() {}

    public static int idleMinutes(String code) {
        if (code == null || !code.regionMatches(true, 0, IDLE, 0, IDLE.length())) return 0;
        String digits = code.substring(IDLE.length());
        return digits.matches("[1-9]|1[0-5]") ? Integer.parseInt(digits) : 0;
    }

    public static String liveCode(String code, String admission, Object minutes, String catalogCode) {
        if ("session_compact_in_progress".equalsIgnoreCase(code) && "IDLE_RECOVERY_PENDING".equals(admission)
                && minutes instanceof Number) {
            double n = ((Number) minutes).doubleValue();
            if (n >= 1 && n <= 15 && n == (int) n) return IDLE + (int) n;
        }
        if (isRefusal(code) || "SERVICE_RESTART".equalsIgnoreCase(code) || "ENGINE_RESTART".equalsIgnoreCase(code)
                || catalogCode.isEmpty() || "unexpected_error".equals(catalogCode)) return code;
        return catalogCode;
    }

    public static boolean waiting(String code) {
        return "SESSION_COMPACT_IN_PROGRESS".equalsIgnoreCase(code) || idleMinutes(code) > 0;
    }

    private static boolean isRefusal(String code) {
        return waiting(code) || "DISPATCH_NOT_ACCEPTED".equalsIgnoreCase(code)
                || "DISPATCH_LOST".equalsIgnoreCase(code) || "ADMISSION_RESTART_UNEXECUTED".equalsIgnoreCase(code);
    }

    private static boolean callbackId(String id) {
        return id != null && (id.startsWith("lsc-") || id.startsWith("dlgcb-") || id.startsWith("cron-origin-"));
    }

    public static boolean callback(Models.ChatMessage msg) {
        return callbackId(msg.clientMessageId) || ("user".equals(msg.role) && callbackId(msg.id));
    }

    public static boolean unstarted(String id, String code, String outcome) {
        return callbackId(id) && ("".equals(outcome) || "not_accepted".equals(outcome)) && isRefusal(code);
    }

    public static boolean unstarted(Models.ChatMessage msg) {
        return unstarted(msg.clientMessageId, msg.errorCode, msg.dispatchOutcome);
    }

    public static boolean waiting(Models.ChatMessage msg) {
        return ("".equals(msg.dispatchOutcome) || "not_accepted".equals(msg.dispatchOutcome)) && waiting(msg.errorCode);
    }

    public static String waitCopy(String code) {
        int minutes = idleMinutes(code);
        return minutes > 0 ? "正在整理长对话，约 " + minutes + " 分钟后可继续。本条消息尚未处理，未计费。"
                : "正在整理长对话，本条消息尚未处理，请稍后继续。";
    }

    public static boolean waitWindowOpen(Models.ChatMessage msg, long now) {
        int minutes = idleMinutes(msg.errorCode);
        return waiting(msg) && minutes > 0 && msg.ts > 0L && msg.ts <= now && now - msg.ts < minutes * 60000L;
    }

    public static boolean canRegenerate(Models.ChatMessage msg) {
        return !callback(msg) && !(waiting(msg) && idleMinutes(msg.errorCode) > 0);
    }

    public static boolean compatibilityError(Models.ChatMessage reply, String owner, String delta) {
        return (!reply.errorCode.isEmpty() || !reply.errorMessage.isEmpty())
                && (owner.isEmpty() || owner.equals(reply.clientMessageId)) && delta.startsWith("[error] ");
    }

    /** A stream ending is not proof of success. Preview only the final frame's own reply. */
    public static String completedPreview(Models.ChatMessage reply, String owner, String stopReason,
            String interrupted, String reconcile, String errorCode) {
        if (reply == null || owner.isEmpty() || !owner.equals(reply.clientMessageId) || !"assistant".equals(reply.role)
                || !reply.errorCode.isEmpty() || !reply.errorMessage.isEmpty() || !interrupted.isEmpty()
                || !reconcile.isEmpty() || !errorCode.isEmpty()) return null;
        String reason = stopReason.toLowerCase(Locale.US);
        if (!"end_turn".equals(reason) && !"stop".equals(reason) && !"completed".equals(reason)) return null;
        String text = reply.text.trim();
        return text.isEmpty() && reply.media.isEmpty() && reply.optionGroups.isEmpty() ? null : text;
    }
}
