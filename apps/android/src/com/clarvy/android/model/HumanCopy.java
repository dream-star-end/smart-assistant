package com.clarvy.android.model;

import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.Locale;

public final class HumanCopy {

    private static final ThreadLocal<GregorianCalendar> MONTH_DAY_CAL =
            new ThreadLocal<GregorianCalendar>() {
                @Override
                protected GregorianCalendar initialValue() {
                    return new GregorianCalendar(Locale.CHINA);
                }
            };

    private static final String[] WEEKDAY_LABELS = new String[] {
            "一", "二", "三", "四", "五", "六", "日"
    };

    private static final String[] FORBIDDEN_ERROR_MARKERS = new String[] {
            "http", "://", "<html", "<!doctype", "<body", "<script",
            "exception", "error", "throwable", "stack", "trace", "java.", "android.",
            "econn", "enet", "ehost", "err_", "ssl", "tls", "socket", "timeout",
            "cron", "token", "cookie", "refresh", "agent", "healthz",
            "openui", "json", "mcp", "websocket",
            "401", "403", "404", "429", "500", "502", "503", "504",
            "1006", "1008", "4503", "4504", "4505", "4506", "4507", "4508", "4509"
    };

    private HumanCopy() {
    }

    public static String toolLabel(String toolName) {
        if (toolName == null) {
            return "执行操作";
        }
        String trimmed = toolName.trim();
        if (trimmed.length() == 0) {
            return "执行操作";
        }
        if ("执行操作".equals(trimmed)
                || "执行系统操作".equals(trimmed)
                || "阅读文件".equals(trimmed)
                || "编辑文件".equals(trimmed)
                || "检索资料".equals(trimmed)
                || "查阅资料".equals(trimmed)
                || "联网搜索".equals(trimmed)
                || "浏览网页".equals(trimmed)
                || "向你确认细节".equals(trimmed)
                || "规划步骤".equals(trimmed)
                || "协同处理".equals(trimmed)
                || "处理请求".equals(trimmed)) {
            return trimmed;
        }

        String compact = normalizeToolCompact(trimmed);

        switch (compact) {
            case "bashtool":
            case "bash":
            case "shell":
            case "runcommand":
            case "exec":
            case "terminal":
            case "command":
                return "执行操作";
            case "readfile":
            case "read":
            case "viewfile":
            case "cat":
            case "readresource":
                return "阅读文件";
            case "writefile":
            case "write":
            case "editfile":
            case "edit":
            case "multiedit":
            case "replacefile":
            case "patchfile":
            case "applypatch":
            case "notebookedit":
                return "编辑文件";
            case "glob":
            case "grep":
            case "searchfiles":
            case "findbyname":
            case "grepsearch":
            case "listdir":
            case "listfiles":
            case "findfiles":
            case "ls":
                return "查阅资料";
            case "websearch":
            case "searchweb":
                return "联网搜索";
            case "webfetch":
            case "fetchurl":
                return "浏览网页";
            case "askuserquestion":
            case "askquestion":
                return "向你确认细节";
            case "plan":
            case "todowrite":
            case "updateplan":
            case "updatesteps":
                return "规划步骤";
            case "subagent":
            case "invokesubagent":
            case "task":
            case "agent":
            case "agentgroup":
                return "协同处理";
            default:
                break;
        }
        if (compact.contains("bashtool") || compact.contains("runcommand")) {
            return "执行操作";
        }
        if (compact.startsWith("browser")) {
            return "浏览网页";
        }
        if (compact.startsWith("delegate")) {
            return "协同处理";
        }
        return "处理请求";
    }

    private static String normalizeToolCompact(String trimmed) {
        int len = trimmed.length();
        char[] buf = new char[len];
        int out = 0;
        for (int i = 0; i < len; i++) {
            char c = trimmed.charAt(i);
            if (c == '_' || c == '-' || c == ' ') {
                continue;
            }
            if (c >= 'A' && c <= 'Z') {
                c = (char) (c + 32);
            }
            buf[out++] = c;
        }
        return new String(buf, 0, out);
    }

    public static String toolStatus(boolean running, boolean isError) {
        if (running) {
            return "进行中…";
        }
        if (isError) {
            return "未获取到结果";
        }
        return "已完成";
    }

    public static String stageStatus(String status, String detail) {
        String s = status != null ? status.trim().toLowerCase(Locale.US) : "";
        String d = detail != null ? detail.trim() : "";

        if ("idle".equals(s) || "done".equals(s) || "completed".equals(s) || "finished".equals(s)) {
            return "";
        }
        if (s.length() == 0 && d.length() == 0) {
            return "";
        }

        if ("engine_starting".equals(s) || "cold_start".equals(s) || "starting".equals(s) || "booting".equals(s)) {
            return "正在为你准备助手…";
        }
        if ("compacting".equals(s) || "compact".equals(s)) {
            return "正在整理历史对话，让回复更流畅…";
        }
        if ("thinking".equals(s) || "reasoning".equals(s)) {
            return "正在思考…";
        }
        if ("tool".equals(s) || "running".equals(s) || "executing".equals(s) || "working".equals(s)) {
            return "正在处理你的请求…";
        }
        if ("waiting_human".equals(s) || "permission".equals(s) || "pending_approval".equals(s)
                || "awaiting_approval".equals(s)) {
            return "等待你的确认";
        }
        if ("reconnecting".equals(s) || "retrying".equals(s)) {
            if (isCleanFriendlyChinese(d)) {
                return d;
            }
            return "网络波动，正在重新连接…";
        }
        if ("connecting".equals(s)) {
            return "正在连接服务…";
        }
        if ("ready".equals(s) || "connected".equals(s)) {
            return "在线";
        }
        if ("disconnected".equals(s) || "offline".equals(s)) {
            if (isCleanFriendlyChinese(d)) {
                return d;
            }
            return "当前未连接";
        }

        if (isCleanFriendlyChinese(d)) {
            return d;
        }
        return "正在处理…";
    }

    public static String friendlyError(int statusCode, String code, String rawMessage) {
        String c = (code != null && code.length() > 0) ? code.trim().toUpperCase(Locale.US) : "";
        String m = (rawMessage != null && rawMessage.length() > 0) ? rawMessage.trim() : "";

        if (c.length() > 0) {
            if ("EMPTY_TOKEN".equals(c)) {
                return "请输入有效的访问令牌";
            }
            if ("EMPTY_FILE".equals(c)) {
                return "所选文件内容为空，请重新选择";
            }
            if ("SERVICE_RESTART".equals(c) || "ENGINE_RESTART".equals(c)) {
                return "服务刚刚完成更新，已有进度已保留，可继续完成剩余内容。";
            }
            if ("SESSION_COMPACT_IN_PROGRESS".equals(c)) {
                return "正在整理历史对话，请稍候几秒再试";
            }
            if ("INVALID_CREDENTIALS".equals(c) || "WRONG_PASSWORD".equals(c) || "BAD_CREDENTIALS".equals(c)) {
                return "邮箱或密码有误，请检查后重试";
            }
            if ("USER_NOT_FOUND".equals(c) || "ACCOUNT_NOT_FOUND".equals(c)) {
                return "未找到该账号，请检查输入是否正确";
            }
            if ("INVALID_REFRESH".equals(c) || "TOKEN_EXPIRED".equals(c) || "AUTH_EXPIRED".equals(c)
                    || "UNAUTHORIZED".equals(c)) {
                return "登录状态已过期，请重新登录";
            }
            if ("TOO_MANY_REQUESTS".equals(c) || c.contains("RATE_LIMIT")) {
                return "操作太频繁了，请稍等片刻再试";
            }
            if ("INSUFFICIENT_CREDITS".equals(c) || "WS_4506".equals(c) || c.contains("QUOTA") || c.contains("BILLING")) {
                return "当前额度不足，请充值后继续";
            }
            if ("WS_4505".equals(c) || "TOO_MANY_CONNECTIONS".equals(c)) {
                return "当前账号在线设备过多，稍后自动重连";
            }
            if ("WS_4507".equals(c) || "MODEL_LOCKED".equals(c) || "MODEL_NOT_ALLOWED".equals(c)
                    || "POLICY_DENIED".equals(c) || "FORBIDDEN".equals(c)) {
                return "当前账号暂不支持此功能或模型";
            }
            if ("WS_4503".equals(c) || "COLD_START".equals(c)) {
                return "正在为你准备助手，请稍候…";
            }
            if ("WS_4504".equals(c) || "WS_4508".equals(c) || "WS_4509".equals(c)) {
                return "服务正在短暂调整，请稍后重试";
            }
            if (c.contains("TURNSTILE") || c.contains("CAPTCHA") || c.contains("CHALLENGE")) {
                return "当前服务需要安全验证，请点按下方「网页安全登录」完成验证";
            }
        }

        if (m.length() > 0) {
            if (m.contains("人机验证") || m.contains("安全验证")) {
                return "当前服务需要安全验证，请点按下方「网页安全登录」完成验证";
            }
            String mLower = m.toLowerCase(Locale.US);
            if (mLower.contains("turnstile") || mLower.contains("captcha")) {
                return "当前服务需要安全验证，请点按下方「网页安全登录」完成验证";
            }
            if (mLower.contains("sslexception") || mLower.contains("sslhandshake") || mLower.contains("certpath")
                    || mLower.contains("trust anchor") || mLower.contains("err_cert") || mLower.contains("certificate")) {
                return "安全连接校验失败，请检查系统时间或网络环境";
            }
            if (mLower.contains("sockettimeout") || mLower.contains("timed out") || mLower.contains("timeout")
                    || mLower.contains("err_timed_out")) {
                return "请求超时，请稍后再试";
            }
            if (mLower.contains("unknownhost") || mLower.contains("unable to resolve host")
                    || mLower.contains("connectexception") || mLower.contains("failed to connect")
                    || mLower.contains("econnrefused") || mLower.contains("enetunreach")
                    || mLower.contains("ehostunreach") || mLower.contains("no route to host")
                    || mLower.contains("network is unreachable") || mLower.contains("err_internet_disconnected")
                    || mLower.contains("err_name_not_resolved") || mLower.contains("err_connection_refused")) {
                return "网络连接不可用，请检查网络后重试";
            }
            if (mLower.contains("eofexception") || mLower.contains("connection reset")
                    || mLower.contains("broken pipe") || mLower.contains("socket closed")
                    || mLower.contains("err_connection_reset") || mLower.contains("err_connection_closed")) {
                return "网络连接中断，请稍后重试";
            }
        }

        if (statusCode == 4503) {
            return "正在为你准备助手，请稍候…";
        }
        if (statusCode == 4504 || statusCode == 4508 || statusCode == 4509) {
            return "服务正在短暂调整，请稍后重试";
        }
        if (statusCode == 4505) {
            return "当前账号在线设备过多，稍后自动重连";
        }
        if (statusCode == 4506) {
            return "当前额度不足，请充值后继续";
        }
        if (statusCode == 4507) {
            return "当前账号暂不支持此功能或模型";
        }
        if (statusCode == 401) {
            if (isCleanFriendlyChinese(m) && (m.contains("密码") || m.contains("账号") || m.contains("邮箱"))) {
                return m;
            }
            return "登录状态已过期，请重新登录";
        }
        if (statusCode == 403) {
            return "当前账号暂不支持此功能或模型";
        }
        if (statusCode == 404) {
            return "请求的内容不存在或已移除";
        }
        if (statusCode == 408) {
            return "请求超时，请稍后再试";
        }
        if (statusCode == 413) {
            return "上传的文件过大，请压缩后重试";
        }
        if (statusCode == 429) {
            return "操作太频繁了，请稍等片刻再试";
        }
        if (statusCode >= 500 && statusCode < 600) {
            return "服务正在短暂调整，请稍后重试";
        }

        if (isCleanFriendlyChinese(m)) {
            return m;
        }

        if (statusCode >= 400 && statusCode < 500) {
            return "请求未能完成，请检查输入后重试";
        }
        if (statusCode == 0 && ("NETWORK_ERROR".equals(c) || c.length() == 0)) {
            return "网络连接不可用，请检查网络后重试";
        }
        return "操作未能完成，请稍后重试";
    }

    public static String serverDisplayName(String baseUrl) {
        if (baseUrl == null) {
            return "从简默认服务";
        }
        String lower = baseUrl.trim().toLowerCase(Locale.US);
        if (lower.length() == 0 || lower.contains("38.55.252.217")) {
            return "从简默认服务";
        }
        if (lower.contains("congjianai.com")) {
            return "从简商业版";
        }
        return "自定义服务";
    }

    public static String taskStatusLabel(String status) {
        if (status == null) {
            return "处理中";
        }
        String s = status.trim().toLowerCase(Locale.US);
        if ("backlog".equals(s) || "todo".equals(s) || "open".equals(s) || "queued".equals(s)) {
            return "待开始";
        }
        if ("in_progress".equals(s) || "running".equals(s) || "doing".equals(s) || "active".equals(s)) {
            return "进行中";
        }
        if ("waiting_human".equals(s) || "pending_approval".equals(s) || "awaiting_approval".equals(s)
                || "review".equals(s) || "needs_approval".equals(s) || "pending".equals(s)) {
            return "待你确认";
        }
        if ("blocked".equals(s)) {
            return "已受阻";
        }
        if ("done".equals(s) || "completed".equals(s) || "closed".equals(s)
                || "archived".equals(s) || "resolved".equals(s)) {
            return "已完成";
        }
        if ("cancelled".equals(s) || "canceled".equals(s)) {
            return "已取消";
        }
        if ("failed".equals(s) || "error".equals(s)) {
            return "未完成";
        }
        return "处理中";
    }

    public static String cronStatusLabel(String lastStatus) {
        if (lastStatus == null) {
            return "已记录";
        }
        String s = lastStatus.trim().toLowerCase(Locale.US);
        if ("ok".equals(s) || "success".equals(s) || "succeeded".equals(s)
                || "completed".equals(s) || "done".equals(s)) {
            return "上次成功";
        }
        if ("running".equals(s) || "in_progress".equals(s)) {
            return "运行中";
        }
        if ("failed".equals(s) || "error".equals(s)) {
            return "上次未完成";
        }
        if ("timeout".equals(s) || "timed_out".equals(s)) {
            return "上次超时";
        }
        if ("skipped".equals(s)) {
            return "已跳过";
        }
        return "已记录";
    }

    public static String decisionSourceLabel(String source) {
        if (source == null) {
            return "待确认";
        }
        String s = source.trim().toLowerCase(Locale.US);
        if ("turn_permission".equals(s) || "permission".equals(s)) {
            return "对话确认";
        }
        if ("connector_write".equals(s) || "connector".equals(s)) {
            return "数据操作";
        }
        if ("taskboard".equals(s) || "board".equals(s) || "ticket".equals(s)) {
            return "操作确认";
        }
        if ("browser_handoff".equals(s) || "browser".equals(s)) {
            return "网页操作";
        }
        if ("cron".equals(s) || "automation".equals(s) || "schedule".equals(s)) {
            return "日程提醒";
        }
        return "待确认";
    }

    public static String formatCronHuman(String cron) {
        if (cron == null) {
            return "自定义计划";
        }
        String trimmed = cron.trim();
        if (trimmed.length() == 0) {
            return "自定义计划";
        }
        String lower = trimmed.toLowerCase(Locale.US);
        if ("@hourly".equals(lower)) {
            return "每小时整点";
        }
        if ("@daily".equals(lower) || "@midnight".equals(lower)) {
            return "每天 00:00";
        }
        if ("@weekly".equals(lower)) {
            return "每周日 00:00";
        }
        if ("@monthly".equals(lower)) {
            return "每月 1 日 00:00";
        }

        String[] parts = splitFiveWhitespaceFields(trimmed);
        if (parts == null) {
            return "自定义计划";
        }

        String minField = parts[0];
        String hourField = parts[1];
        String domField = parts[2];
        String monthField = parts[3];
        String dowField = parts[4];

        boolean allDom = "*".equals(domField) || "?".equals(domField);
        boolean allMonth = "*".equals(monthField);
        boolean allDow = "*".equals(dowField) || "?".equals(dowField);

        if (minField.startsWith("*/") && "*".equals(hourField) && allDom && allMonth && allDow) {
            int step = parseNonNegativeInt(minField.substring(2));
            if (step == 1) {
                return "每分钟";
            }
            if (step > 1 && step <= 59) {
                return "每 " + step + " 分钟";
            }
            return "自定义计划";
        }

        int minute = parseNonNegativeInt(minField);
        if (minute < 0 || minute > 59) {
            return "自定义计划";
        }

        if (hourField.startsWith("*/") && allDom && allMonth && allDow) {
            int step = parseNonNegativeInt(hourField.substring(2));
            if (step == 1 && minute == 0) {
                return "每小时整点";
            }
            if (step > 1 && step <= 23 && minute == 0) {
                return "每 " + step + " 小时";
            }
            return "自定义计划";
        }

        if ("*".equals(hourField) && allDom && allMonth && allDow) {
            if (minute == 0) {
                return "每小时整点";
            }
            return "每小时第 " + minute + " 分";
        }

        int hour = parseNonNegativeInt(hourField);
        if (hour < 0 || hour > 23) {
            return "自定义计划";
        }
        String hhmm = formatTwoDigits(hour) + ":" + formatTwoDigits(minute);

        if (allDom && allMonth) {
            if (allDow) {
                return "每天 " + hhmm;
            }
            boolean[] days = parseWeekdays(dowField);
            if (days == null) {
                return "自定义计划";
            }
            int count = 0;
            for (int i = 0; i < 7; i++) {
                if (days[i]) {
                    count++;
                }
            }
            if (count == 0) {
                return "自定义计划";
            }
            if (count == 7) {
                return "每天 " + hhmm;
            }
            if (count == 5 && days[0] && days[1] && days[2] && days[3] && days[4]) {
                return "工作日 " + hhmm;
            }
            if (count == 2 && days[5] && days[6]) {
                return "每周末 " + hhmm;
            }
            StringBuilder sb = new StringBuilder("每周");
            boolean first = true;
            for (int i = 0; i < 7; i++) {
                if (days[i]) {
                    if (!first) {
                        sb.append('、');
                    }
                    sb.append(WEEKDAY_LABELS[i]);
                    first = false;
                }
            }
            sb.append(' ').append(hhmm);
            return sb.toString();
        }

        if (!allDom && allMonth && allDow) {
            int dom = parseNonNegativeInt(domField);
            if (dom >= 1 && dom <= 31) {
                return "每月 " + dom + " 日 " + hhmm;
            }
        }

        if (!allDom && !allMonth && allDow) {
            int dom = parseNonNegativeInt(domField);
            int month = parseNonNegativeInt(monthField);
            if (month >= 1 && month <= 12 && dom >= 1 && dom <= 31) {
                return month + "月" + dom + "日 " + hhmm;
            }
        }

        return "定时提醒";
    }

    public static String formatChineseRelativeTime(long ts) {
        if (ts <= 0L) {
            return "";
        }
        long millis = ts < 100000000000L ? (ts * 1000L) : ts;
        long now = System.currentTimeMillis();
        long diff = now - millis;
        if (diff < 0L) {
            diff = 0L;
        }
        if (diff < 60000L) {
            return "刚刚";
        }
        if (diff < 3600000L) {
            return (diff / 60000L) + " 分钟前";
        }
        if (diff < 86400000L) {
            return (diff / 3600000L) + " 小时前";
        }
        if (diff < 172800000L) {
            return "昨天";
        }
        if (diff < 604800000L) {
            return (diff / 86400000L) + " 天前";
        }
        GregorianCalendar cal = MONTH_DAY_CAL.get();
        if (cal == null) {
            cal = new GregorianCalendar(Locale.CHINA);
        }
        cal.setTimeInMillis(millis);
        int m = cal.get(Calendar.MONTH) + 1;
        int d = cal.get(Calendar.DAY_OF_MONTH);
        char[] out = new char[6];
        out[0] = (char) ('0' + (m / 10));
        out[1] = (char) ('0' + (m % 10));
        out[2] = '月';
        out[3] = (char) ('0' + (d / 10));
        out[4] = (char) ('0' + (d % 10));
        out[5] = '日';
        return new String(out);
    }

    // --- Internal helpers ---

    private static boolean isCleanFriendlyChinese(String text) {
        if (text == null) {
            return false;
        }
        String trimmed = text.trim();
        int len = trimmed.length();
        if (len == 0 || len > 120) {
            return false;
        }
        boolean hasCjk = false;
        boolean hasAsciiMarkerChar = false;
        for (int i = 0; i < len; i++) {
            char ch = trimmed.charAt(i);
            if (ch >= '\u4e00' && ch <= '\u9fff') {
                hasCjk = true;
            } else if ((ch >= 'A' && ch <= 'Z')
                    || (ch >= 'a' && ch <= 'z')
                    || (ch >= '0' && ch <= '9')
                    || ch == '<' || ch == ':') {
                hasAsciiMarkerChar = true;
            }
        }
        if (!hasCjk) {
            return false;
        }
        if (!hasAsciiMarkerChar) {
            return true;
        }
        if (containsIpLikePattern(trimmed)) {
            return false;
        }
        String lower = trimmed.toLowerCase(Locale.US);
        String[] forbidden = FORBIDDEN_ERROR_MARKERS;
        for (int i = 0; i < forbidden.length; i++) {
            if (lower.contains(forbidden[i])) {
                return false;
            }
        }
        return true;
    }

    private static boolean containsIpLikePattern(String text) {
        int dots = 0;
        int digitsInGroup = 0;
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if (ch >= '0' && ch <= '9') {
                digitsInGroup++;
            } else if (ch == '.' && digitsInGroup > 0 && digitsInGroup <= 3) {
                dots++;
                digitsInGroup = 0;
            } else {
                if (dots >= 3 && digitsInGroup > 0) {
                    return true;
                }
                dots = 0;
                digitsInGroup = 0;
            }
        }
        return dots >= 3 && digitsInGroup > 0;
    }

    private static int parseNonNegativeInt(String raw) {
        if (raw == null || raw.length() == 0) {
            return -1;
        }
        int value = 0;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c < '0' || c > '9') {
                return -1;
            }
            value = value * 10 + (c - '0');
            if (value > 100000) {
                return -1;
            }
        }
        return value;
    }

    private static String formatTwoDigits(int value) {
        return value < 10 ? ("0" + value) : String.valueOf(value);
    }

    private static String[] splitFiveWhitespaceFields(String s) {
        String[] out = new String[5];
        int count = 0;
        int n = s.length();
        int i = 0;
        while (i < n) {
            while (i < n && s.charAt(i) <= ' ') {
                i++;
            }
            if (i >= n) {
                break;
            }
            int start = i;
            while (i < n && s.charAt(i) > ' ') {
                i++;
            }
            if (count >= 5) {
                return null;
            }
            out[count++] = s.substring(start, i);
        }
        return count == 5 ? out : null;
    }

    private static boolean[] parseWeekdays(String field) {
        if (field == null || field.length() == 0) {
            return null;
        }
        boolean[] days = new boolean[7]; // 0=Mon .. 5=Sat, 6=Sun
        int n = field.length();
        int startPos = 0;
        while (startPos <= n) {
            int comma = field.indexOf(',', startPos);
            int endPos = comma >= 0 ? comma : n;
            String tok = field.substring(startPos, endPos).trim();
            if (tok.length() == 0) {
                return null;
            }
            int dash = tok.indexOf('-');
            if (dash > 0) {
                int start = parseCronDowIndex(tok.substring(0, dash));
                int end = parseCronDowIndex(tok.substring(dash + 1));
                if (start < 0 || end < 0) {
                    return null;
                }
                if (start <= end) {
                    for (int d = start; d <= end; d++) {
                        days[d] = true;
                    }
                } else {
                    for (int d = start; d < 7; d++) {
                        days[d] = true;
                    }
                    for (int d = 0; d <= end; d++) {
                        days[d] = true;
                    }
                }
            } else {
                int idx = parseCronDowIndex(tok);
                if (idx < 0) {
                    return null;
                }
                days[idx] = true;
            }
            if (comma < 0) {
                break;
            }
            startPos = comma + 1;
        }
        return days;
    }

    // Maps cron DOW (0/7/SUN -> 6=Sun, 1/MON -> 0=Mon, ..., 6/SAT -> 5=Sat)
    private static int parseCronDowIndex(String raw) {
        if (raw == null) {
            return -1;
        }
        String s = raw.trim().toLowerCase(Locale.US);
        if ("0".equals(s) || "7".equals(s) || "sun".equals(s)) {
            return 6;
        }
        if ("1".equals(s) || "mon".equals(s)) {
            return 0;
        }
        if ("2".equals(s) || "tue".equals(s)) {
            return 1;
        }
        if ("3".equals(s) || "wed".equals(s)) {
            return 2;
        }
        if ("4".equals(s) || "thu".equals(s)) {
            return 3;
        }
        if ("5".equals(s) || "fri".equals(s)) {
            return 4;
        }
        if ("6".equals(s) || "sat".equals(s)) {
            return 5;
        }
        return -1;
    }
}
