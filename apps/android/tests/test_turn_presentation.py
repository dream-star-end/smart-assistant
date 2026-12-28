"""Offline JVM replay of the production turn presentation policy (JDK 11+)."""
from pathlib import Path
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
        for (String raw : new String[]{"请求失败：MODEL_POOL_BUSY", "读取失败：/tmp/work", "验证失败：Bearer abcd",
                "发生异常（追踪号 req-a）", "同步失败：invalid credentials"}) {
            assert !raw.equals(HumanCopy.friendlyError(0, "UNKNOWN", raw)) : raw;
        }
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


if __name__ == "__main__":
    test_turn_presentation()
