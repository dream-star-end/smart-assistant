"""Offline JVM test of the exact navigation and refresh predicates; requires a JDK."""
import subprocess
import tempfile
from pathlib import Path

src = Path(__file__).resolve().parents[1] / "src/com/clarvy/android"
screen = (src / "ui/WorkbenchScreen.java").read_text()
api = (src / "net/ClarvyApiClient.java").read_text()


def predicate(source, name):
    start = source.index("    private static boolean " + name + "(")
    return source[start:source.index("\n    }", start) + 6]


def test_client_policy():
    assert "if (isEmbeddedDocument(uri.toString()))" in screen
    refresh = api[api.index("private boolean refreshTokenBlockingInternal"):api.index("store.clearAuth();")]
    assert "isTerminalRefreshError(err.code) && refreshToken.equals(store.getRefreshToken())" in refresh
    code = "class Policy {\n" + predicate(screen, "isEmbeddedDocument") + "\n" + predicate(api, "isTerminalRefreshError") + """
    public static void main(String[] args) {
        for (String url : new String[]{"about:blank", "about:srcdoc", "about:srcdoc#section"})
            assert isEmbeddedDocument(url) : url;
        for (String url : new String[]{"about:srcdocx", "about:srcdoc?x", "about:config", "file:///a", "javascript:x"})
            assert !isEmbeddedDocument(url) : url;
        for (String code : new String[]{"TOKEN_REVOKED", "INVALID_REFRESH", "ACCOUNT_DISABLED", "VALIDATION"})
            assert isTerminalRefreshError(code) : code;
        for (String code : new String[]{"HTTP_401", "", "REFRESH_RACE", "NETWORK_ERROR", "UNAUTHORIZED", null})
            assert !isTerminalRefreshError(code) : code;
    }
}
"""
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "Policy.java"
        path.write_text(code)
        subprocess.run(["javac", str(path)], check=True)
        subprocess.run(["java", "-ea", "-cp", directory, "Policy"], check=True)


if __name__ == "__main__":
    test_client_policy()
