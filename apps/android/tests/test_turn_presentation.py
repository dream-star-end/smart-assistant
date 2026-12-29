"""Offline JVM replay of the production turn presentation policy (JDK 11+)."""
from pathlib import Path
import os
import subprocess
import tempfile


def test_turn_presentation():
    src = Path(__file__).resolve().parents[1] / "src/com/clarvy/android"
    code = """
import com.clarvy.android.model.*;
class CheckPresentation {
    public static void main(String[] args) {
        final String compact = "session_compact_in_progress";
        final String idle = "IDLE_RECOVERY_PENDING";
        final String code = TurnPresentation.liveCode(compact, idle, 7, compact);
        assert code.equals(idle + ":7");
        assert TurnPresentation.waitCopy(code).contains("7 分钟");
        for (Object bad : new Object[]{null, "7", 7.5, 0, 16, true}) {
            assert TurnPresentation.liveCode(compact, idle, bad, compact).equals(compact);
        }
        assert !TurnPresentation.waiting("IDLE_RECOVERY_PENDING:01");
        assert !TurnPresentation.waiting("IDLE_RECOVERY_PENDING:16");
        for (String id : new String[]{"lsc-a", "dlgcb-2", "cron-origin-3"}) {
            assert TurnPresentation.unstarted(id, code, "not_accepted");
            assert TurnPresentation.unstarted(id, "DISPATCH_LOST", "");
            assert !TurnPresentation.unstarted(id, compact, "executed_error");
            assert !TurnPresentation.unstarted(id, "AUTH_ERROR", "");
        }
        Models.ChatMessage msg = new Models.ChatMessage();
        msg.role = "user";
        msg.id = "lsc-legacy-id";
        assert TurnPresentation.callback(msg);
        assert !TurnPresentation.canRegenerate(msg);
        msg.clientMessageId = "ordinary";
        msg.role = "assistant";
        msg.errorCode = code;
        assert !TurnPresentation.unstarted(msg);
        assert !TurnPresentation.canRegenerate(msg);
        msg.ts = 123456789L;
        assert TurnPresentation.waitWindowOpen(msg, msg.ts + 1000L);
        assert !TurnPresentation.waitWindowOpen(msg, msg.ts + 7L * 60000L);
        msg.errorCode = compact;
        assert TurnPresentation.canRegenerate(msg);
        msg.errorCode = "AUTH_ERROR";
        assert TurnPresentation.canRegenerate(msg);
        assert TurnPresentation.compatibilityError(msg, "ordinary", "[error] MODEL_NOT_AVAILABLE");
        assert !TurnPresentation.compatibilityError(msg, "other", "[error] MODEL_NOT_AVAILABLE");
        assert !TurnPresentation.compatibilityError(msg, "ordinary", "保留真实回答");
        msg.text = "部分内容";
        assert TurnPresentation.completedPreview(msg, "ordinary", "end_turn", "", "", "") == null;
        msg.errorCode = "";
        assert !TurnPresentation.compatibilityError(msg, "ordinary", "[error] 实际示例");
        assert TurnPresentation.completedPreview(msg, "other", "end_turn", "", "", "") == null;
        assert TurnPresentation.completedPreview(msg, "ordinary", "end_turn", "service_restart", "", "") == null;
        assert TurnPresentation.completedPreview(msg, "ordinary", "end_turn", "", "interrupted", "") == null;
        assert TurnPresentation.completedPreview(msg, "ordinary", "end_turn", "", "", "ENGINE_ERROR") == null;
        for (String stop : new String[]{"error", "user_cancelled", "max_tokens", ""}) {
            assert TurnPresentation.completedPreview(msg, "ordinary", stop, "", "", "") == null;
        }
        assert "部分内容".equals(TurnPresentation.completedPreview(msg, "ordinary", "end_turn", "", "", ""));
        msg.text = "";
        assert TurnPresentation.completedPreview(msg, "ordinary", "stop", "", "", "") == null;
        msg.media.add(new Models.MediaAttachment());
        assert "".equals(TurnPresentation.completedPreview(msg, "ordinary", "stop", "", "", ""));
        assert HumanCopy.friendlyError(0, "AUTH_ERROR", "bad credential").contains("认证");
        assert HumanCopy.friendlyError(0, "", "图片太大，请选择 5 MB 以内的文件").startsWith("图片太大");

        // 1. Business Chinese prompts with numbers ("限500字") and short English terms must never be swallowed.
        for (String cleanMsg : new String[]{
                "正文限500字",
                "输入内容不能超过 500 字，当前已输入 518 字",
                "子 Agent 正在运行，请等待完成后再试",
                "剩余 Token 额度不足，请精简上下文后重试",
                "请上传合法的 JSON 配置文件",
                "该 MCP 服务尚未授权，请先在设置中完成绑定",
                "当前模型暂不支持生成 OpenUI 交互组件",
                "定时 Cron 表达式格式不正确，请使用 5 段格式",
                "刷新 Refresh 过于频繁，请在 30 秒后重试",
                "请先修正表格中的 Error 提示列后再导入",
                "仅支持上传 PDF/Word/Excel 文档",
                "今日配额已使用 404/429 次",
                "单次最多返回 500 条记录，请缩小查询范围",
                "摘要最多返回500字，请分段提交",
                "单页最多返回 400 个结果",
                "日志最多返回 500 行内容",
                "导出数据单次最多返回 500 MB"
        }) {
            assert cleanMsg.equals(HumanCopy.friendlyError(400, "VALIDATION", cleanMsg)) : cleanMsg;
        }

        // 2. HTTP 403/404/408/413/429 preserve explicit Chinese server reasons, falling back only when empty/technical.
        assert "当前组织已关闭外部站点发布权限".equals(
                HumanCopy.friendlyError(403, "", "当前组织已关闭外部站点发布权限"));
        assert "仅工作区管理员可修改该设置".equals(
                HumanCopy.friendlyError(403, "FORBIDDEN", "仅工作区管理员可修改该设置"));
        assert "当前账号暂不支持此功能或模型".equals(
                HumanCopy.friendlyError(403, "FORBIDDEN", "Forbidden"));
        assert "该归档文件已过期，无法召回".equals(
                HumanCopy.friendlyError(404, "", "该归档文件已过期，无法召回"));
        assert "未找到对应的定时任务".equals(
                HumanCopy.friendlyError(404, "NOT_FOUND", "未找到对应的定时任务"));
        assert "请求的内容不存在或已移除".equals(
                HumanCopy.friendlyError(404, "", "Cannot GET /api/v3/sessions"));
        assert "生成视频等待超过 500 秒，请缩短时长后重试".equals(
                HumanCopy.friendlyError(408, "", "生成视频等待超过 500 秒，请缩短时长后重试"));
        assert "单个附件不能超过 500 MB".equals(
                HumanCopy.friendlyError(413, "", "单个附件不能超过 500 MB"));
        assert "今日免费生图次数（500次）已达上限".equals(
                HumanCopy.friendlyError(429, "RATE_LIMIT", "今日免费生图次数（500次）已达上限"));

        // 3. >120-char valid Chinese explanations are preserved (lightly truncated only above 300 chars).
        String longChinese = "由于当前工作区开启了严格的文献合规策略，单次批量上传的参考资料总大小不能超过 500 MB，"
                + "且暂不支持包含宏脚本的旧版模板文件。请先将需要精读的章节导出为标准 PDF/Word 文档后再重新发起分析，"
                + "当前会话中已整理的大纲与长期记忆索引均已安全保留，无需重新创建新对话。";
        assert longChinese.length() > 120 && longChinese.length() <= 300;
        assert longChinese.equals(HumanCopy.friendlyError(400, "", longChinese));

        StringBuilder veryLong = new StringBuilder();
        for (int i = 0; i < 12; i++) {
            veryLong.append("单次导入的文档章节正文限500字以内，请拆分后继续处理。");
        }
        String veryLongOut = HumanCopy.friendlyError(400, "", veryLong.toString());
        assert veryLongOut.startsWith("单次导入的文档章节正文限500字以内") && veryLongOut.endsWith("…");
        assert veryLongOut.length() == 301;

        // 4. Real stacktraces, machine codes, HTTP diagnostics, internal paths, HTML/JSON, and secrets are intercepted.
        for (String raw : new String[]{
                "请求失败：MODEL_POOL_BUSY",
                "读取失败：/tmp/work",
                "验证失败：Bearer abcd",
                "发生异常（追踪号 req-a）",
                "同步失败：invalid credentials",
                "保存失败：HTTP 503",
                "上游服务返回 502，请稍后再试",
                "接口返回: 500",
                "执行异常：java.lang.NullPointerException: Attempt to invoke method\\n\\tat com.clarvy.android.MainActivity.onCreate(MainActivity.java:128)",
                "渲染异常：TypeError: Cannot read properties of undefined\\n    at render (ChatView.ts:88:12)",
                "脚本失败：Traceback (most recent call last):\\n  File \\"/opt/app/worker.py\\", line 42, in main",
                "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>",
                "{\\"error\\":{\\"code\\":\\"INTERNAL_ERROR\\"}}",
                "密钥校验失败 sk-abcdefgh1234567890",
                "连接上游节点 10.24.0.15 超时"
        }) {
            String out = HumanCopy.friendlyError(0, "UNKNOWN", raw);
            assert !raw.equals(out) : raw;
            assert !out.contains("NullPointerException") && !out.contains("MainActivity.java")
                    && !out.contains("sk-abcdefgh") && !out.contains("MODEL_POOL_BUSY") : out;
        }

        // 5. Computer tool label & remote approval summary / security validation.
        for (String toolName : new String[]{
                "Computer", "computer", "mcp__ocbridge__Computer", "MCP__OCBRIDGE__COMPUTER",
                "mcp_ocbridge_Computer", "default_api:mcp_ocbridge_Computer", "操作电脑"
        }) {
            assert "操作电脑".equals(HumanCopy.toolLabel(toolName)) : toolName;
            assert "操作电脑".equals(HumanCopy.toolLabelForItem(toolName, "", "")) : toolName;
        }
        assert HumanCopy.isComputerTool("Computer");
        assert HumanCopy.isComputerTool("mcp__ocbridge__Computer");
        assert !HumanCopy.isComputerTool("Bash");

        String summary = "允许本次对话在「记事本」中查看界面和执行操作";
        assert HumanCopy.permissionSummary("Computer", summary, "computer-access", false)
                .contains(summary);
        assert HumanCopy.permissionSummary("Computer", summary, "computer-access", false)
                .contains("授权仅限本次对话");
        assert HumanCopy.permissionSummary("mcp__ocbridge__Computer", summary, "computer-capture", false)
                .contains("窗口的画面会发送给本次对话的模型");
        assert HumanCopy.permissionSummary("computer", summary, "computer-risk", false)
                .contains("鼠标或键盘");
        assert HumanCopy.permissionSummary("MCP__OCBRIDGE__COMPUTER", summary, "computer-critical", false)
                .contains("不可撤销");
        assert "操作详情不完整，请拒绝后重新发起。".equals(
                HumanCopy.permissionSummary("Computer", "不要复述的内容", "computer-risk", true));
        assert "操作详情不完整，请拒绝后重新发起。".equals(
                HumanCopy.permissionSummary("Computer", "", "computer-unknown", false));

        Models.SessionMeta s = new Models.SessionMeta();
        s.lastErrorCode = code;
        s.lastOutcome = "not_accepted";
        assert !"error".equals(s.statusDotKind());
        s.lastOutcome = "executed_error";
        assert "error".equals(s.statusDotKind());
    }
}
"""
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "CheckPresentation.java"
        path.write_text(code, encoding="utf-8")
        subprocess.run(["javac", "--release", "8", "-encoding", "UTF-8", "-proc:none", "-d", directory,
                        *sorted((src / "model").glob("*.java")), path], check=True)
        subprocess.run(["java", "-ea", "-cp", directory, "CheckPresentation"], check=True)

    android_jar = os.environ.get("ANDROID_JAR", "")
    if android_jar and Path(android_jar).is_file():
        perm_code = """
import org.json.JSONObject;
import com.clarvy.android.model.*;
import com.clarvy.android.net.ClarvyApiClient;
class CheckComputerPermission {
    public static void main(String[] args) throws Exception {
        JSONObject valid = new JSONObject();
        valid.put("requestId", "req-comp-1");
        valid.put("toolName", "mcp__ocbridge__Computer");
        valid.put("expiresAt", 1893456000000L);
        valid.put("inputPreview", "不要复述的内容");
        JSONObject ij = new JSONObject();
        ij.put("computerReason", "computer-access");
        ij.put("summary", "允许本次对话在「记事本」中查看界面和执行操作");
        valid.put("inputJson", ij);

        Models.PermissionRequestItem item = ClarvyApiClient.parsePermissionItem(valid, "sess-1");
        assert !item.approvalInvalid;
        assert item.expiresAt == 1893456000000L;
        assert "computer-access".equals(item.computerReason);
        assert "允许本次对话在「记事本」中查看界面和执行操作".equals(item.inputPreview);
        String rendered = HumanCopy.permissionSummary(
                item.toolName, item.inputPreview, item.computerReason, item.approvalInvalid);
        assert rendered.contains("允许本次对话在「记事本」中查看界面和执行操作");
        assert rendered.contains("授权仅限本次对话");
        assert !rendered.contains("不要复述的内容");

        JSONObject extraField = new JSONObject();
        extraField.put("requestId", "req-comp-2");
        extraField.put("toolName", "Computer");
        JSONObject badIj = new JSONObject();
        badIj.put("computerReason", "computer-risk");
        badIj.put("summary", "输入文字");
        badIj.put("text", "不要复述的内容");
        extraField.put("inputJson", badIj);
        Models.PermissionRequestItem invalidItem = ClarvyApiClient.parsePermissionItem(extraField, "sess-1");
        assert invalidItem.approvalInvalid;
        assert "".equals(invalidItem.inputPreview);
        String badRendered = HumanCopy.permissionSummary(
                invalidItem.toolName, invalidItem.inputPreview, invalidItem.computerReason, invalidItem.approvalInvalid);
        assert "操作详情不完整，请拒绝后重新发起。".equals(badRendered);
        assert !badRendered.contains("不要复述的内容");

        // Reconnect replay: unconfirmed local optimistic settled=true (serverSettled=false) must reopen,
        // whereas server-confirmed serverSettled=true must stay settled across duplicate request frames.
        java.lang.reflect.Constructor<com.clarvy.android.net.ChatStreamController> ctor =
                com.clarvy.android.net.ChatStreamController.class.getDeclaredConstructor(ClarvyApiClient.class);
        ctor.setAccessible(true);
        com.clarvy.android.net.ChatStreamController ctrl = ctor.newInstance((ClarvyApiClient) null);
        java.lang.reflect.Method onReq = com.clarvy.android.net.ChatStreamController.class
                .getDeclaredMethod("handlePermissionRequest", String.class, JSONObject.class);
        onReq.setAccessible(true);
        java.lang.reflect.Method onSettled = com.clarvy.android.net.ChatStreamController.class
                .getDeclaredMethod("handlePermissionSettled", String.class, JSONObject.class);
        onSettled.setAccessible(true);

        java.lang.reflect.Method getState = com.clarvy.android.net.ChatStreamController.class
                .getDeclaredMethod("getOrCreateSessionState", String.class);
        getState.setAccessible(true);
        Object st = getState.invoke(ctrl, "sess-1");
        java.lang.reflect.Field msgsField = st.getClass().getDeclaredField("messages");
        msgsField.setAccessible(true);

        onReq.invoke(ctrl, "sess-1", valid);
        java.util.List<?> internalMsgs = (java.util.List<?>) msgsField.get(st);
        Models.ChatMessage row = (Models.ChatMessage) internalMsgs.get(0);
        assert !row.permission.settled && !row.permission.serverSettled;

        // Simulate local optimistic click that never reached server (settled=true, serverSettled=false).
        row.permission.settled = true;
        row.permission.serverSettled = false;
        row.permission.behavior = "allow";

        // Server replays pending outbound.permission_request after reconnect -> must reopen!
        onReq.invoke(ctrl, "sess-1", valid);
        Models.ChatMessage reopened = (Models.ChatMessage) internalMsgs.get(0);
        assert !reopened.permission.settled && !reopened.permission.serverSettled;

        // Server confirms outbound.permission_settled -> subsequent duplicate request stays settled!
        JSONObject settledFrame = new JSONObject();
        settledFrame.put("requestId", "req-comp-1");
        settledFrame.put("behavior", "allow");
        onSettled.invoke(ctrl, "sess-1", settledFrame);
        Models.ChatMessage confirmed = (Models.ChatMessage) internalMsgs.get(0);
        assert confirmed.permission.settled;
        assert confirmed.permission.serverSettled;

        onReq.invoke(ctrl, "sess-1", valid);
        Models.ChatMessage stillSettled = (Models.ChatMessage) internalMsgs.get(0);
        assert stillSettled.permission.settled && stillSettled.permission.serverSettled;
        assert "allow".equals(stillSettled.permission.behavior);
    }
}
"""
        with tempfile.TemporaryDirectory() as directory:
            res_gen = Path(directory) / "R.java"
            res_gen.write_text(
                "package com.clarvy.android;\npublic final class R {\n"
                "  public static final class drawable { public static final int ic_shield_alert = 1; }\n"
                "  public static final class string { public static final int action_deny = 2; public static final int action_submit = 3; }\n"
                "  public static final class style { public static final int ClarvyBottomSheetDialog = 4; }\n"
                "}\n",
                encoding="utf-8",
            )
            json_shim = Path(directory) / "JSONObject.java"
            json_shim.write_text(
                "package org.json;\n"
                "import java.util.*;\n"
                "public class JSONObject {\n"
                "  public static final Object NULL = new Object();\n"
                "  private final Map<String, Object> m = new LinkedHashMap<String, Object>();\n"
                "  public JSONObject() {}\n"
                "  public JSONObject(String s) {}\n"
                "  public JSONObject put(String k, Object v) { m.put(k, v); return this; }\n"
                "  public boolean has(String k) { return m.containsKey(k); }\n"
                "  public Object opt(String k) { return m.get(k); }\n"
                "  public boolean isNull(String k) { Object v = m.get(k); return v == null || v == NULL; }\n"
                "  public int length() { return m.size(); }\n"
                "  public Iterator<String> keys() { return m.keySet().iterator(); }\n"
                "  public String optString(String k) { return optString(k, \"\"); }\n"
                "  public String optString(String k, String d) { Object v = m.get(k); return v == null ? d : String.valueOf(v); }\n"
                "  public boolean optBoolean(String k) { return optBoolean(k, false); }\n"
                "  public boolean optBoolean(String k, boolean d) { Object v = m.get(k); return v instanceof Boolean ? ((Boolean) v).booleanValue() : d; }\n"
                "  public long optLong(String k) { return optLong(k, 0L); }\n"
                "  public long optLong(String k, long d) { Object v = m.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }\n"
                "  public double optDouble(String k, double d) { Object v = m.get(k); return v instanceof Number ? ((Number) v).doubleValue() : d; }\n"
                "  public int optInt(String k) { return optInt(k, 0); }\n"
                "  public int optInt(String k, int d) { Object v = m.get(k); return v instanceof Number ? ((Number) v).intValue() : d; }\n"
                "  public JSONObject optJSONObject(String k) { Object v = m.get(k); return v instanceof JSONObject ? (JSONObject) v : null; }\n"
                "  public JSONArray optJSONArray(String k) { Object v = m.get(k); return v instanceof JSONArray ? (JSONArray) v : null; }\n"
                "  public String toString() { return m.toString(); }\n"
                "}\n",
                encoding="utf-8",
            )
            looper_shim = Path(directory) / "Looper.java"
            looper_shim.write_text(
                "package android.os;\n"
                "public class Looper {\n"
                "  private static final Looper MAIN = new Looper();\n"
                "  public static Looper getMainLooper() { return MAIN; }\n"
                "  public static Looper myLooper() { return MAIN; }\n"
                "}\n",
                encoding="utf-8",
            )
            handler_shim = Path(directory) / "Handler.java"
            handler_shim.write_text(
                "package android.os;\n"
                "public class Handler {\n"
                "  public Handler() {}\n"
                "  public Handler(Looper l) {}\n"
                "  public boolean post(Runnable r) { return true; }\n"
                "  public boolean postDelayed(Runnable r, long d) { return true; }\n"
                "  public void removeCallbacks(Runnable r) {}\n"
                "  public void removeCallbacksAndMessages(Object t) {}\n"
                "}\n",
                encoding="utf-8",
            )
            check_file = Path(directory) / "CheckComputerPermission.java"
            check_file.write_text(perm_code, encoding="utf-8")
            subprocess.run([
                "javac", "--release", "8", "-encoding", "UTF-8", "-proc:none",
                "-cp", android_jar, "-d", directory,
                json_shim, looper_shim, handler_shim,
                *sorted((src / "model").glob("*.java")),
                *sorted((src / "storage").glob("*.java")),
                *sorted((src / "net").glob("*.java")),
                res_gen, check_file,
            ], check=True)
            subprocess.run([
                "java", "-ea", "-cp", f"{directory}:{android_jar}", "CheckComputerPermission"
            ], check=True)


if __name__ == "__main__":
    test_turn_presentation()

