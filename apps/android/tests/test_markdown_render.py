"""Offline JVM text regression: ANDROID_JAR=.../android.jar python3 -B tests/test_markdown_render.py.

Compile the production Markdown parser and the exact inline renderer with a text-only
Spannable sink. This checks emitted text, not Android layout, fonts or touch targets.
"""
import os
import re
import subprocess
import tempfile
from pathlib import Path

src = Path(__file__).resolve().parents[1] / 'src/com/clarvy/android'
screen = (src / 'ui/ChatScreen.java').read_text()


def member(signature):
    start = screen.index('    private ' + signature)
    end = screen.index('\n    }', start)
    return screen[start:end + 6]


members = [member(sig) for sig in (
    'static final class InlineParseResult', 'InlineParseResult parseInlineMarkdown(',
    'static int findClosingInlineMath(', 'static boolean isCurrencyLikeToken(',
    'static int findClosingSingleStar(', 'static int findBalancedCloseParen(',
    'static boolean isUrlStartBoundary(', 'static int scanBareUrlEnd(', 'static int countChar(',
)]
# Keep the actual text-producing loop and all parsing decisions. Strip only visual style calls.
renderer = re.sub(r'(?m)^ +sb\.setSpan\(.*\);$', '', '\n'.join(members))
renderer = renderer.replace('SpannableStringBuilder', 'StringBuilder')
verify = r"""
import com.clarvy.android.net.MarkdownParser;
import com.clarvy.android.model.Models;

class Check {
    int count, failed;
    void check(String msg, String want, String got) {
        count++;
        if (!got.equals(want)) {
            System.out.println("FAIL " + msg + " expected " + want + " got " + got);
            failed++;
        }
    }
    void inline(String text, String expected) {
        Models.MarkdownBlock b = MarkdownParser.parse(text).blocks.get(0);
        check(text, expected, parseInlineMarkdown(b.text).text.toString().trim());
    }
    void run() {
        inline("预算$10-$20", "预算$10-$20");
        inline("原价$100，现价$80", "原价$100，现价$80");
        inline("会员$9/月，企业$20/月", "会员$9/月，企业$20/月");
        inline("年费$1,200.50/月费$110.50", "年费$1,200.50/月费$110.50");
        inline("预算$25，面积$x^2$", "预算$25，面积x²");
        inline("单价 $50", "单价 $50");
        inline("预算$10-$", "预算$10-$");
        inline("模板 ${user}，公式$x^2$", "模板 ${user}，公式x²");
        inline("每月$10/月，折扣$x^2$", "每月$10/月，折扣x²");
        inline("模板 ${name}/${price}", "模板 ${name}/${price}");
        inline("代码 `$10-$20`", "代码  $10-$20");
        inline("公式 $x^2$", "公式 x²");
        inline("代数 $2x+1$", "代数 2x+1");
        inline("算式 $10-5$", "算式 10-5");
        inline("结果 $\\frac{1}{2}$", "结果 1 / 2");
        inline("链接 [价格$10-$20](https://example.org)", "链接 价格$10-$20");
        Models.MarkdownBlock code = MarkdownParser.parse("```js\nconst s = `${a}/${b}`;\n```").blocks.get(0);
        check("code", "code", code.type);
        check("template", "const s = `${a}/${b}`;", code.text.trim());
        Models.MarkdownBlock list = MarkdownParser.parse("3. 甲\n  - 子\n4. 乙").blocks.get(0);
        check("levels", "[0, 1, 0]", list.itemLevels.toString());
        check("start", "3", String.valueOf(list.startNumber));
        System.out.println("Android render checks=" + count + " failed=" + failed);
        if (failed != 0) throw new AssertionError("mismatches: " + failed);
    }
    public static void main(String[] args) { new Check().run(); }
"""
with tempfile.TemporaryDirectory() as tmp:
    java = Path(tmp) / 'Check.java'
    java.write_text(verify + renderer + '\n}\n')
    subprocess.run(['javac', '-proc:none', '--release', '8', '-encoding', 'UTF-8',
                    '-cp', os.environ['ANDROID_JAR'], '-d', tmp,
                    src / 'model/HumanCopy.java', src / 'model/Models.java',
                    src / 'net/MarkdownParser.java', java], check=True)
    subprocess.run(['java', '-cp', tmp, 'Check'], check=True)
