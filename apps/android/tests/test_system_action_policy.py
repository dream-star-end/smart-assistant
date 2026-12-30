"""Offline JVM + static policy test for Android & Harmony system_action cards."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ANDROID_CHAT_SCREEN = ROOT / "apps/android/src/com/clarvy/android/ui/ChatScreen.java"
HARMONY_PARSER = ROOT / "apps/harmony/entry/src/main/ets/components/ChatUiCardParser.ets"
HARMONY_ITEM = ROOT / "apps/harmony/entry/src/main/ets/components/ChatMessageItem.ets"


def extract_static_method(source: str, signature_prefix: str) -> str:
    start = source.index(signature_prefix)
    brace_start = source.index("{", start)
    depth = 0
    for idx in range(brace_start, len(source)):
        ch = source[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return source[start : idx + 1]
    raise AssertionError(f"Unclosed method: {signature_prefix}")


class TestSystemActionClientPolicy(unittest.TestCase):
    def test_android_system_action_routing_and_no_fake_approval(self):
        src = ANDROID_CHAT_SCREEN.read_text(encoding="utf-8")

        # 1. Protocol routing recognizes both system_action (primary) and system_proposal (legacy)
        self.assertIn('"system_action".equals(type)', src)
        self.assertIn('"system_proposal".equals(type)', src)

        # 2. Extract and run the exact Java predicate methods on JVM
        is_sys = extract_static_method(src, "    private static boolean isSystemActionApprovalType(")
        fallback = extract_static_method(src, "    private static String resolveApprovalFallbackTitle(")
        java_code = (
            "class SystemActionPolicy {\n"
            + is_sys
            + "\n"
            + fallback
            + """
    public static void main(String[] args) {
        assert isSystemActionApprovalType("system_action");
        assert isSystemActionApprovalType("system_proposal");
        assert !isSystemActionApprovalType("task_approval");
        assert !isSystemActionApprovalType("governance_approval");
        assert !isSystemActionApprovalType("callout");
        assert "系统操作确认".equals(resolveApprovalFallbackTitle("system_action"));
        assert "系统设置变更确认".equals(resolveApprovalFallbackTitle("system_proposal"));
        assert "高风险操作审批".equals(resolveApprovalFallbackTitle("governance_approval"));
        assert "任务审批确认".equals(resolveApprovalFallbackTitle("task_approval"));
    }
}
"""
        )
        if shutil.which("javac") and shutil.which("java"):
            with tempfile.TemporaryDirectory() as directory:
                java_file = Path(directory) / "SystemActionPolicy.java"
                java_file.write_text(java_code, encoding="utf-8")
                subprocess.run(["javac", str(java_file)], check=True)
                subprocess.run(["java", "-ea", "-cp", directory, "SystemActionPolicy"], check=True)

        # 3. Ensure system_action cards never use local fake approval or send chat text to fake execution
        approval_start = src.index("private View buildApprovalUiCard(")
        approval_end = src.index("private View buildUiCalloutCard(", approval_start)
        approval_body = src[approval_start:approval_end]
        self.assertIn('String localDecision = isSystemAction ? "" : lookupApprovalDecision(cardKey, refKey);', approval_body)
        self.assertIn('if (isSystemAction) {', approval_body)
        self.assertIn('"前往网页端确认"', approval_body)
        self.assertIn('"刷新状态"', approval_body)
        sys_branch = approval_body[approval_body.index("if (isSystemAction) {") : approval_body.index("return card;\n        }", approval_body.index("if (isSystemAction) {"))]
        self.assertNotIn("recordApprovalDecision", sys_branch)
        self.assertNotIn("onSendMessage", sys_branch)
        self.assertNotIn("已批准执行", sys_branch)

    def test_harmony_system_action_routing_and_no_fake_approval(self):
        parser_src = HARMONY_PARSER.read_text(encoding="utf-8")
        item_src = HARMONY_ITEM.read_text(encoding="utf-8")

        self.assertIn("export function isSystemActionUiCardType(rawType: string): boolean", parser_src)
        self.assertIn("lower === 'system_action' || lower === 'system_proposal'", parser_src)
        self.assertIn("resolvedType === 'system_action'", parser_src)
        self.assertIn("'系统操作确认'", parser_src)

        # Harmony submitApprovalDecision must guard against system_action / system_proposal
        submit_start = item_src.index("private submitApprovalDecision(")
        submit_end = item_src.index("private isAudioUrlPlaying(", submit_start)
        submit_body = item_src[submit_start:submit_end]
        self.assertIn("if (isSystemActionUiCardType(card.rawType)) {", submit_body)

        # Harmony UI renders web confirmation and refresh buttons for system_action cards
        self.assertIn("if (this.isSystemActionCard(blockIdx)) {", item_src)
        self.assertIn("Text('前往网页端确认')", item_src)
        self.assertIn("Text('刷新状态')", item_src)


if __name__ == "__main__":
    unittest.main()
