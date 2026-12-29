package com.clarvy.android.model;

import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.Locale;
import java.util.regex.Pattern;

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

    private static final int MAX_RAW_ERROR_INPUT_LEN = 2000;
    private static final int MAX_DISPLAY_ERROR_LEN = 300;

    // Case-sensitive UPPER_SNAKE_CASE machine error codes (e.g. MODEL_POOL_BUSY, ERR_TIMED_OUT).
    private static final Pattern TECH_UPPER_SNAKE_CODE =
            Pattern.compile("\\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\\b");

    // Exception/Error class names, Java/Android/Harmony packages, and stack trace locations.
    private static final Pattern TECH_EXCEPTION_OR_STACK = Pattern.compile(
            "(?i)(?:\\b[a-z]+(?:error|exception|throwable)\\b"
                    + "|\\b(?:java|javax|kotlin|android|androidx|dalvik|org\\.json|okhttp3|ohos)\\.[a-z0-9_.$]+"
                    + "|(?:^|[\\r\\n])\\s*at\\s+[a-z0-9_.$<>]+\\s*\\([^)\\r\\n]*\\)"
                    + "|\\bat\\s+[a-z0-9_.$<>]+\\s*\\([^)\\r\\n]*:\\d+(?::\\d+)?\\)"
                    + "|\\btraceback\\s*\\(most recent call last\\)"
                    + "|\\bstack\\s*trace\\b"
                    + "|\\b\\w+\\.(?:[cm]?[jt]sx?|ets|java|kt|py|go|rs):\\d+(?::\\d+)?\\b)");

    // Errno constants, signals, process diagnostics, and raw English failure phrases.
    private static final Pattern TECH_ERRNO_AND_PHRASES = Pattern.compile(
            "(?i)(?:\\bfatal:\\s|\\b(?:econn\\w+|etimedout|enotfound|eacces|epipe|enoent|eai_again|errno"
                    + "|enospc|ehostunreach|enetunreach|oom|cuda|cudnn|sqlstate|gpu-[a-z0-9-]+"
                    + "|sig(?:term|kill|abrt|segv|pipe)|exit=\\d+|sha=[a-f0-9]{7,}"
                    + "|unexpected token|failed to fetch|fetch failed|load failed|network request failed"
                    + "|internal server error|bad gateway|too many requests|service unavailable"
                    + "|request failed|fail-closed|invalid (?:credentials|token|api key)"
                    + "|sync failed|permission denied|unauthorized|connection refused|connection reset"
                    + "|broken pipe|out of memory|unhandled rejection"
                    + "|cannot (?:read|set) propert(?:y|ies)|(?:undefined|null) is not"
                    + "|sql syntax|internal failure)\\b)");

    // Explicit HTTP / WebSocket status diagnostics (never bare numbers or Chinese quantities like "返回 500 条").
    private static final Pattern TECH_HTTP_OR_WS_CODE = Pattern.compile(
            "(?i)(?:\\bhttp(?:/[\\d.]+)?\\s*[:：]?\\s*|(?:请求失败|状态码|返回|status)\\s*[:：=(（]?\\s*)[45]\\d\\d\\b"
                    + "(?!\\d|\\s*(?:条|字|词|个|次|项|行|列|页|篇|张|份|件|位|名|人|天|小时|分钟|秒|毫秒|点|积分|元|块|折|倍|层|级|步|轮|批|组|套|款|种|类|[kmgt]?i?b\\b|%|％))"
                    + "|\\bws[ _-]?(?:10\\d\\d|45\\d\\d)\\b");

    // Raw URLs, internal filesystem paths, and loopback host:port endpoints.
    private static final Pattern TECH_URL_OR_PATH = Pattern.compile(
            "(?i)(?:https?|wss?|file)://\\S"
                    + "|(?:^|[^a-z0-9])/(?:api|home|opt|var|usr|run|tmp|etc|root|workspace|mnt|srv|app|data|proc|system|sdcard)/"
                    + "|[a-z]:\\\\"
                    + "|\\b(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0):\\d+\\b");

    // Raw HTML/JSON payloads, trace/request identifiers, and credentials/secrets.
    private static final Pattern TECH_MARKUP_TRACE_SECRET = Pattern.compile(
            "(?i)<(?:!doctype|/?[a-z][a-z0-9]*[\\s>/])"
                    + "|\\{\\s*\"|\"\\s*:\\s*\"|\\[object Object\\]"
                    + "|\\b(?:request|trace|session|dispatch|clientMessage)Id\\b"
                    + "|[跟追]踪号|(?:错误码|请求编号|请求\\s*ID)\\s*[:：]"
                    + "|\\b(?:bearer\\s+\\S|sk-[a-z0-9_-]{8,}|eyJ[\\w-]+\\.[\\w-]+\\."
                    + "|(?:token|authorization|cookie|secret|password|api[ -]?key)\\s*[:=])"
                    + "|(?:令牌|密钥|密码)\\s*[:：=]\\s*\\S");

    private HumanCopy() {
    }

    public static final int CODE_COLLAPSE_THRESHOLD_LINES = 40;
    public static final int CODE_COLLAPSE_PREVIEW_LINES = 24;
    public static final int WIDE_VIEWPORT_BREAKPOINT_DP = 600;
    public static final int MAX_READING_COLUMN_DP = 768;

    public static String toolLabel(String toolName) {
        if (toolName == null) {
            return "执行操作";
        }
        String trimmed = toolName.trim();
        if (trimmed.length() == 0) {
            return "执行操作";
        }
        if ("执行操作".equals(trimmed)
                || "执行终端操作".equals(trimmed)
                || "执行系统操作".equals(trimmed)
                || "阅读文件".equals(trimmed)
                || "编辑文件".equals(trimmed)
                || "编辑代码".equals(trimmed)
                || "检索代码".equals(trimmed)
                || "检索资料".equals(trimmed)
                || "查阅资料".equals(trimmed)
                || "联网搜索".equals(trimmed)
                || "浏览网页".equals(trimmed)
                || "提取网页内容".equals(trimmed)
                || "创作多媒体".equals(trimmed)
                || "发布站点".equals(trimmed)
                || "检索学术文献".equals(trimmed)
                || "检索记忆".equals(trimmed)
                || "管理任务".equals(trimmed)
                || "调整系统设置".equals(trimmed)
                || "管理定时提醒".equals(trimmed)
                || "加载技能".equals(trimmed)
                || "调用扩展工具".equals(trimmed)
                || "向你确认细节".equals(trimmed)
                || "规划步骤".equals(trimmed)
                || "协同处理".equals(trimmed)
                || "操作电脑".equals(trimmed)
                || "处理请求".equals(trimmed)) {
            return trimmed;
        }

        // Strip MCP server prefix: mcp__<server>__<tool> or mcp_<server>_<tool>
        String unwrapped = stripMcpToolPrefix(trimmed);
        String compact = normalizeToolCompact(unwrapped);
        String fullCompact = normalizeToolCompact(trimmed);

        String mapped = mapCompactToolName(compact);
        if (mapped != null) {
            return mapped;
        }
        if (!fullCompact.equals(compact)) {
            mapped = mapCompactToolName(fullCompact);
            if (mapped != null) {
                return mapped;
            }
        }
        if (compact.contains("bashtool") || compact.contains("runcommand") || compact.contains("ocbash")) {
            return "执行终端操作";
        }
        if (compact.startsWith("browser") || compact.contains("playwright") || compact.contains("ocbrowser")) {
            return "浏览网页";
        }
        if (compact.contains("ocstudio") || compact.contains("ocmuse") || compact.contains("imagegen")) {
            return "创作多媒体";
        }
        if (compact.contains("ocsite") || compact.contains("publishsite")) {
            return "发布站点";
        }
        if (compact.contains("ocweb") || compact.contains("extracturl")) {
            return "提取网页内容";
        }
        if (compact.contains("oclit") || compact.contains("occite") || compact.contains("ocingest")) {
            return "检索学术文献";
        }
        if (compact.startsWith("delegate") || compact.contains("swarm") || compact.contains("subagent")) {
            return "协同处理";
        }
        if (compact.contains("memory") || compact.contains("archival") || compact.contains("coresearch")
                || compact.contains("sessionsearch")) {
            return "检索记忆";
        }
        if (compact.contains("reminder") || compact.contains("cron") || compact.contains("schedule")) {
            return "管理定时提醒";
        }
        if (compact.contains("task") || compact.contains("ticket") || compact.contains("approval")) {
            return "管理任务";
        }
        if (compact.contains("system") || compact.contains("proposal")) {
            return "调整系统设置";
        }
        if (compact.contains("skill")) {
            return "加载技能";
        }
        return "处理请求";
    }

    /**
     * Context-aware label for a ToolItem: refines generic Bash/oc_bash calls when invoking
     * first-class Clarvy V5 CLI tools (oc-browser, oc-studio, oc-site, oc-web, oc-lit, etc.).
     */
    public static String toolLabelForItem(String toolName, String summary, String inputPreview) {
        String base = toolLabel(toolName);
        if ("执行终端操作".equals(base) || "执行操作".equals(base) || "处理请求".equals(base)) {
            String hint = detectPlatformCliVerb(summary);
            if (hint == null) {
                hint = detectPlatformCliVerb(inputPreview);
            }
            if (hint != null) {
                return hint;
            }
        }
        return base;
    }

    /**
     * Extracts a sanitized single-file basename (or safe host) for expanded ProcessDisclosure steps.
     * Strictly strips absolute paths, directory prefixes, and raw JSON syntax.
     */
    public static String extractToolTargetBasename(String toolName, String summary, String inputPreview) {
        String candidate = extractTargetFromText(inputPreview);
        if (candidate.length() == 0) {
            candidate = extractTargetFromText(summary);
        }
        if (candidate.length() == 0) {
            return "";
        }
        if (candidate.length() > 36) {
            candidate = candidate.substring(0, 35) + "…";
        }
        return candidate;
    }

    public static boolean isComputerTool(String toolName) {
        if (toolName == null) {
            return false;
        }
        String trimmed = toolName.trim();
        if (trimmed.length() == 0) {
            return false;
        }
        String unwrapped = stripMcpToolPrefix(trimmed);
        String compact = normalizeToolCompact(unwrapped);
        return "computer".equals(compact)
                || "computeruse".equals(compact)
                || "desktopcomputer".equals(compact);
    }

    public static String computerReasonHint(String computerReason) {
        if (computerReason == null) {
            return "";
        }
        String r = computerReason.trim().toLowerCase(Locale.US);
        if ("computer-access".equals(r)) {
            return "授权仅限本次对话。请先收起不想分享的内容。";
        }
        if ("computer-capture".equals(r)) {
            return "当前窗口的画面会发送给本次对话的模型，可能包含私人信息。";
        }
        if ("computer-critical".equals(r)) {
            return "此操作可能对外发送内容或造成不可撤销的更改，请先核对目标。";
        }
        if ("computer-risk".equals(r)) {
            return "此操作会使用电脑的鼠标或键盘，请先核对目标。";
        }
        return "";
    }

    public static boolean isValidComputerSummary(String summary) {
        if (summary == null) {
            return false;
        }
        String trimmed = summary.trim();
        if (trimmed.length() == 0 || trimmed.length() > 200) {
            return false;
        }
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            return false;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c < 0x20 || c == 0x7f || c == '\u2028' || c == '\u2029') {
                return false;
            }
        }
        return true;
    }

    public static String permissionSummary(String toolName, String rawSummaryOrPreview) {
        return permissionSummary(toolName, rawSummaryOrPreview, "", false);
    }

    public static String permissionSummary(String toolName, String rawSummaryOrPreview,
                                           String computerReason, boolean approvalInvalid) {
        String preview = rawSummaryOrPreview != null ? rawSummaryOrPreview.trim() : "";
        if (isComputerTool(toolName)) {
            if (approvalInvalid) {
                return "操作详情不完整，请拒绝后重新发起。";
            }
            String reason = computerReason != null ? computerReason.trim() : "";
            if (reason.length() > 0) {
                String hint = computerReasonHint(reason);
                if (hint.length() == 0 || !isValidComputerSummary(preview)) {
                    return "操作详情不完整，请拒绝后重新发起。";
                }
                return preview + "\n" + hint;
            }
            if (isValidComputerSummary(preview) && containsCjkChar(preview)) {
                return preview;
            }
            if (preview.length() == 0) {
                return "助手请求执行「操作电脑」操作，请先核对目标窗口内容。";
            }
            return "操作详情不完整，请拒绝后重新发起。";
        }

        String actionName = toolLabel(toolName);
        if (preview.length() > 0 && preview.length() <= 200
                && !preview.startsWith("{") && !preview.startsWith("[")
                && !preview.contains("\":") && !preview.contains("{\n") && !preview.contains("\\n")
                && !preview.contains("sudo ") && !preview.contains("rm ") && !preview.contains("--")
                && containsCjkChar(preview) && !isTechnicalErrorText(preview)) {
            return preview;
        }
        return "助手请求执行「" + actionName + "」操作，确认后将继续为你处理。";
    }

    private static String stripMcpToolPrefix(String raw) {
        String s = raw;
        String lower = s.toLowerCase(Locale.US);
        if (lower.startsWith("default_api:")) {
            s = s.substring("default_api:".length());
            lower = s.toLowerCase(Locale.US);
        }
        if (lower.startsWith("ocbridge:")) {
            s = s.substring("ocbridge:".length());
            lower = s.toLowerCase(Locale.US);
        }
        int idx = 0;
        while (lower.startsWith("mcp__", idx)) {
            int afterServer = s.indexOf("__", idx + 5);
            if (afterServer > idx + 5 && afterServer + 2 < s.length()) {
                idx = afterServer + 2;
            } else {
                break;
            }
        }
        if (idx > 0 && idx < s.length()) {
            return s.substring(idx);
        }
        if (lower.startsWith("mcp_ocbridge_")) {
            String rest = s.substring("mcp_ocbridge_".length());
            if (rest.toLowerCase(Locale.US).startsWith("mcp__")) {
                return stripMcpToolPrefix(rest);
            }
            return rest;
        }
        if (lower.startsWith("ocbridge__")) {
            return s.substring("ocbridge__".length());
        }
        return s;
    }

    private static String mapCompactToolName(String compact) {
        switch (compact) {
            case "computer":
            case "computeruse":
            case "desktopcomputer":
                return "操作电脑";
            case "bashtool":
            case "bash":
            case "ocbash":
            case "shell":
            case "runcommand":
            case "exec":
            case "terminal":
            case "command":
                return "执行终端操作";
            case "readfile":
            case "read":
            case "viewfile":
            case "cat":
            case "readresource":
            case "listresources":
                return "阅读文件";
            case "writefile":
            case "write":
            case "editfile":
            case "edit":
            case "multiedit":
            case "replacefile":
            case "replacefilecontent":
            case "multireplacefilecontent":
            case "patchfile":
            case "applypatch":
            case "notebookedit":
                return "编辑代码";
            case "glob":
            case "grep":
            case "searchfiles":
            case "findbyname":
            case "grepsearch":
            case "listdir":
            case "listfiles":
            case "findfiles":
            case "ls":
                return "检索代码";
            case "websearch":
            case "searchweb":
                return "联网搜索";
            case "webfetch":
            case "fetchurl":
            case "ocbrowser":
                return "浏览网页";
            case "ocweb":
                return "提取网页内容";
            case "ocstudio":
            case "ocmuse":
            case "och3":
            case "imagegenerator":
                return "创作多媒体";
            case "ocsite":
                return "发布站点";
            case "oclit":
            case "occite":
            case "ocingest":
                return "检索学术文献";
            case "ocmemory":
            case "coresearch":
            case "sessionsearch":
            case "projectsearch":
            case "archivaladd":
            case "archivalsearch":
            case "archivaldelete":
                return "检索记忆";
            case "octask":
            case "taskcreate":
            case "taskupdate":
            case "presenttaskapproval":
            case "taskoutput":
            case "taskstop":
                return "管理任务";
            case "ocsystem":
            case "systemproposal":
                return "调整系统设置";
            case "createreminder":
            case "updatereminder":
            case "deletereminder":
            case "listreminders":
            case "croncreate":
            case "cronlist":
                return "管理定时提醒";
            case "askuserquestion":
            case "askquestion":
                return "向你确认细节";
            case "plan":
            case "todowrite":
            case "updateplan":
            case "updatesteps":
                return "规划步骤";
            case "skill":
            case "skillview":
            case "skillsearch":
            case "skillsave":
                return "加载技能";
            case "searchextratools":
            case "executeextratool":
                return "调用扩展工具";
            case "subagent":
            case "invokesubagent":
            case "definesubagent":
            case "managesubagents":
            case "task":
            case "agent":
            case "agentgroup":
            case "swarm":
            case "postmessage":
            case "readboard":
            case "swarmwait":
            case "sendmessage":
            case "sendtoagent":
            case "delegatetask":
            case "delegatetasks":
            case "runworkflow":
                return "协同处理";
            default:
                return null;
        }
    }

    private static String detectPlatformCliVerb(String raw) {
        if (raw == null || raw.length() < 6) {
            return null;
        }
        String lower = raw.toLowerCase(Locale.US);
        if (lower.contains("oc-browser")) {
            return "浏览网页";
        }
        if (lower.contains("oc-studio") || lower.contains("oc-muse") || lower.contains("oc-h3")) {
            return "创作多媒体";
        }
        if (lower.contains("oc-site")) {
            return "发布站点";
        }
        if (lower.contains("oc-web")) {
            return "提取网页内容";
        }
        if (lower.contains("oc-lit") || lower.contains("oc-cite") || lower.contains("oc-ingest")) {
            return "检索学术文献";
        }
        if (lower.contains("oc-memory")) {
            return "检索记忆";
        }
        if (lower.contains("oc-task")) {
            return "管理任务";
        }
        if (lower.contains("oc-system")) {
            return "调整系统设置";
        }
        return null;
    }

    private static String extractTargetFromText(String raw) {
        if (raw == null) {
            return "";
        }
        String s = raw.trim();
        if (s.length() == 0) {
            return "";
        }
        String pathVal = extractJsonStringField(s, "file_path");
        if (pathVal.length() == 0) pathVal = extractJsonStringField(s, "filePath");
        if (pathVal.length() == 0) pathVal = extractJsonStringField(s, "notebook_path");
        if (pathVal.length() == 0) pathVal = extractJsonStringField(s, "path");
        if (pathVal.length() == 0) pathVal = extractJsonStringField(s, "Path");
        if (pathVal.length() > 0) {
            return sanitizePathBasename(pathVal);
        }
        String urlVal = extractJsonStringField(s, "url");
        if (urlVal.length() > 0) {
            return extractSafeUrlHost(urlVal);
        }
        int httpIdx = s.indexOf("https://");
        if (httpIdx < 0) httpIdx = s.indexOf("http://");
        if (httpIdx >= 0) {
            String host = extractSafeUrlHost(s.substring(httpIdx));
            if (host.length() > 0) {
                return host;
            }
        }
        String tokenPath = findFirstPathTokenWithExt(s);
        if (tokenPath.length() > 0) {
            return sanitizePathBasename(tokenPath);
        }
        if (s.indexOf('{') < 0 && s.indexOf('}') < 0 && s.indexOf('/') < 0 && s.indexOf('\\') < 0
                && s.indexOf(' ') < 0 && hasFileExtensionDot(s) && s.length() <= 48) {
            return s;
        }
        return "";
    }

    private static String extractJsonStringField(String json, String key) {
        String needle = "\"" + key + "\"";
        int idx = json.indexOf(needle);
        if (idx < 0) {
            return "";
        }
        int p = idx + needle.length();
        int n = json.length();
        while (p < n && (json.charAt(p) == ' ' || json.charAt(p) == '\t' || json.charAt(p) == ':')) {
            p++;
        }
        if (p >= n || json.charAt(p) != '"') {
            return "";
        }
        p++;
        StringBuilder sb = new StringBuilder();
        while (p < n) {
            char c = json.charAt(p++);
            if (c == '\\' && p < n) {
                sb.append(json.charAt(p++));
                continue;
            }
            if (c == '"') {
                return sb.toString().trim();
            }
            sb.append(c);
        }
        return sb.toString().trim();
    }

    private static String findFirstPathTokenWithExt(String s) {
        int n = s.length();
        int i = 0;
        while (i < n) {
            while (i < n && isPathDelimiter(s.charAt(i))) {
                i++;
            }
            int start = i;
            while (i < n && !isPathDelimiter(s.charAt(i))) {
                i++;
            }
            if (i > start) {
                String tok = s.substring(start, i);
                if (tok.indexOf('/') >= 0 && !tok.startsWith("http://") && !tok.startsWith("https://")) {
                    String base = sanitizePathBasename(tok);
                    if (base.length() > 0 && hasFileExtensionDot(base)) {
                        return tok;
                    }
                }
            }
        }
        return "";
    }

    private static boolean isPathDelimiter(char c) {
        return c <= ' ' || c == '"' || c == '\'' || c == ',' || c == ';' || c == '(' || c == ')'
                || c == '[' || c == ']' || c == '{' || c == '}' || c == '`';
    }

    private static String sanitizePathBasename(String path) {
        if (path == null) {
            return "";
        }
        String p = path.trim();
        while (p.endsWith("/") || p.endsWith("\\")) {
            p = p.substring(0, p.length() - 1);
        }
        int q = p.indexOf('?');
        if (q >= 0) {
            p = p.substring(0, q);
        }
        int hash = p.indexOf('#');
        if (hash >= 0) {
            p = p.substring(0, hash);
        }
        int slash = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
        String base = (slash >= 0 && slash + 1 < p.length()) ? p.substring(slash + 1) : p;
        int colon = base.indexOf(':');
        if (colon > 0) {
            base = base.substring(0, colon);
        }
        base = base.trim();
        if (base.length() == 0 || ".".equals(base) || "..".equals(base)) {
            return "";
        }
        if (base.indexOf('{') >= 0 || base.indexOf('}') >= 0 || base.indexOf('=') >= 0) {
            return "";
        }
        return base;
    }

    private static String extractSafeUrlHost(String rawUrl) {
        if (rawUrl == null) {
            return "";
        }
        int schemeEnd = rawUrl.indexOf("://");
        if (schemeEnd < 0) {
            return "";
        }
        int start = schemeEnd + 3;
        int n = rawUrl.length();
        int end = start;
        while (end < n) {
            char c = rawUrl.charAt(end);
            if (c == '/' || c == '?' || c == '#' || c <= ' ' || c == '"' || c == '\'' || c == ')' || c == '}') {
                break;
            }
            end++;
        }
        if (end <= start) {
            return "";
        }
        String hostPort = rawUrl.substring(start, end);
        int at = hostPort.lastIndexOf('@');
        if (at >= 0 && at + 1 < hostPort.length()) {
            hostPort = hostPort.substring(at + 1);
        }
        int colon = hostPort.indexOf(':');
        String host = colon > 0 ? hostPort.substring(0, colon) : hostPort;
        if (containsIpLikePattern(host)) {
            return "";
        }
        return host;
    }

    private static boolean hasFileExtensionDot(String name) {
        int dot = name.lastIndexOf('.');
        if (dot <= 0 || dot >= name.length() - 1) {
            return false;
        }
        int extLen = name.length() - dot - 1;
        if (extLen < 1 || extLen > 8) {
            return false;
        }
        for (int i = dot + 1; i < name.length(); i++) {
            char c = name.charAt(i);
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9'))) {
                return false;
            }
        }
        return true;
    }

    public static int countCodeLines(String codeText) {
        if (codeText == null || codeText.length() == 0) {
            return 0;
        }
        int lines = 1;
        int n = codeText.length();
        for (int i = 0; i < n; i++) {
            if (codeText.charAt(i) == '\n') {
                lines++;
            }
        }
        return lines;
    }

    public static boolean shouldCollapseCodeBlock(String codeText, boolean streaming) {
        if (streaming) {
            return false;
        }
        return countCodeLines(codeText) > CODE_COLLAPSE_THRESHOLD_LINES;
    }

    public static String sliceCodePreviewLines(String codeText, int previewLines) {
        if (codeText == null || codeText.length() == 0 || previewLines <= 0) {
            return "";
        }
        int n = codeText.length();
        int lineBreaks = 0;
        for (int i = 0; i < n; i++) {
            if (codeText.charAt(i) == '\n') {
                lineBreaks++;
                if (lineBreaks >= previewLines) {
                    return codeText.substring(0, i);
                }
            }
        }
        return codeText;
    }

    public static int computeReadingColumnWidthPx(int viewportWidthPx, float density) {
        if (viewportWidthPx <= 0) {
            return 0;
        }
        float safeDensity = density > 0f ? density : 1f;
        float viewportDp = viewportWidthPx / safeDensity;
        if (viewportDp >= WIDE_VIEWPORT_BREAKPOINT_DP) {
            int maxPx = Math.round(MAX_READING_COLUMN_DP * safeDensity);
            return Math.min(viewportWidthPx, maxPx);
        }
        return viewportWidthPx;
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
        String cleaned = sanitizeUserChineseError(m);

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
            if (TurnPresentation.waiting(c)) {
                return TurnPresentation.waitCopy(c);
            }
            if ("AUTH_ERROR".equals(c)) {
                return "模型服务认证未通过，请重新验证服务账号或联系管理员。";
            }
            if ("INVALID_CREDENTIALS".equals(c) || "WRONG_PASSWORD".equals(c) || "BAD_CREDENTIALS".equals(c)) {
                return cleaned.length() > 0 ? cleaned : "邮箱或密码有误，请检查后重试";
            }
            if ("USER_NOT_FOUND".equals(c) || "ACCOUNT_NOT_FOUND".equals(c)) {
                return cleaned.length() > 0 ? cleaned : "未找到该账号，请检查输入是否正确";
            }
            if ("INVALID_REFRESH".equals(c) || "TOKEN_EXPIRED".equals(c) || "AUTH_EXPIRED".equals(c)
                    || "UNAUTHORIZED".equals(c)) {
                return "登录状态已过期，请重新登录";
            }
            if ("WS_4505".equals(c) || "TOO_MANY_CONNECTIONS".equals(c)) {
                return "当前账号在线设备过多，稍后自动重连";
            }
            if ("WS_4506".equals(c)) {
                return cleaned.length() > 0 ? cleaned : "当前额度不足，请充值后继续";
            }
            if ("WS_4507".equals(c)) {
                return cleaned.length() > 0 ? cleaned : "当前账号暂不支持此功能或模型";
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
            if ("TOO_MANY_REQUESTS".equals(c) || c.contains("RATE_LIMIT")) {
                return cleaned.length() > 0 ? cleaned : "操作太频繁了，请稍等片刻再试";
            }
            if ("INSUFFICIENT_CREDITS".equals(c) || c.contains("QUOTA") || c.contains("BILLING")) {
                return cleaned.length() > 0 ? cleaned : "当前额度不足，请充值后继续";
            }
            if ("MODEL_LOCKED".equals(c) || "MODEL_NOT_ALLOWED".equals(c)
                    || "POLICY_DENIED".equals(c) || "FORBIDDEN".equals(c)) {
                return cleaned.length() > 0 ? cleaned : "当前账号暂不支持此功能或模型";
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
            // Only apply English transport exception heuristics when m is not already clean Chinese copy.
            if (cleaned.length() == 0) {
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
            return cleaned.length() > 0 ? cleaned : "当前额度不足，请充值后继续";
        }
        if (statusCode == 4507) {
            return cleaned.length() > 0 ? cleaned : "当前账号暂不支持此功能或模型";
        }
        if (statusCode == 401) {
            if (cleaned.length() > 0 && (m.contains("密码") || m.contains("账号")
                    || m.contains("邮箱") || m.contains("验证码"))) {
                return cleaned;
            }
            return "登录状态已过期，请重新登录";
        }
        if (statusCode >= 500 && statusCode < 600) {
            return "服务正在短暂调整，请稍后重试";
        }

        // Preserve explicit Chinese business reasons before HTTP 403/404/408/413/429 fallback copy.
        if (cleaned.length() > 0) {
            return cleaned;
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

    private static boolean containsCjkChar(String text) {
        if (text == null) {
            return false;
        }
        int len = text.length();
        for (int i = 0; i < len; i++) {
            char ch = text.charAt(i);
            if (ch >= '\u4e00' && ch <= '\u9fff') {
                return true;
            }
        }
        return false;
    }

    private static boolean isTechnicalErrorText(String text) {
        if (text == null || text.length() == 0) {
            return false;
        }
        for (int i = 0; i < text.length(); i++) {
            char ch = text.charAt(i);
            if ((ch < 0x20 && ch != '\n' && ch != '\r' && ch != '\t') || ch == 0x7f) {
                return true;
            }
        }
        if (containsIpLikePattern(text)) {
            return true;
        }
        return TECH_UPPER_SNAKE_CODE.matcher(text).find()
                || TECH_EXCEPTION_OR_STACK.matcher(text).find()
                || TECH_ERRNO_AND_PHRASES.matcher(text).find()
                || TECH_HTTP_OR_WS_CODE.matcher(text).find()
                || TECH_URL_OR_PATH.matcher(text).find()
                || TECH_MARKUP_TRACE_SECRET.matcher(text).find();
    }

    private static String sanitizeUserChineseError(String text) {
        if (text == null) {
            return "";
        }
        String trimmed = text.trim();
        int len = trimmed.length();
        if (len == 0 || len > MAX_RAW_ERROR_INPUT_LEN) {
            return "";
        }
        if (!containsCjkChar(trimmed) || isTechnicalErrorText(trimmed)) {
            return "";
        }
        StringBuilder sb = new StringBuilder(Math.min(len, MAX_DISPLAY_ERROR_LEN + 4));
        boolean prevSpace = false;
        for (int i = 0; i < len; i++) {
            char ch = trimmed.charAt(i);
            if (ch == '\r' || ch == '\n' || ch == '\t') {
                if (!prevSpace && sb.length() > 0) {
                    sb.append(' ');
                    prevSpace = true;
                }
            } else {
                sb.append(ch);
                prevSpace = (ch == ' ');
            }
        }
        String normalized = sb.toString().trim();
        if (normalized.length() == 0) {
            return "";
        }
        if (normalized.length() > MAX_DISPLAY_ERROR_LEN) {
            return normalized.substring(0, MAX_DISPLAY_ERROR_LEN) + "…";
        }
        return normalized;
    }

    private static boolean cleanError(String text) {
        return sanitizeUserChineseError(text).length() > 0;
    }

    private static boolean isCleanFriendlyChinese(String text) {
        if (text == null) {
            return false;
        }
        String trimmed = text.trim();
        int len = trimmed.length();
        if (len == 0 || len > 120) {
            return false;
        }
        if (trimmed.indexOf('\n') >= 0 || trimmed.indexOf('\r') >= 0) {
            return false;
        }
        return containsCjkChar(trimmed) && !isTechnicalErrorText(trimmed);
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
