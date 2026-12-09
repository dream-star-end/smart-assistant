# Playwright Local Webapp Testing Patterns

Ready-to-use Python Playwright patterns adapted for Clarvy (从简) container and local testing environments. Save temporary debug outputs under `/tmp/` and user-facing verification screenshots under `/home/agent/.openclaude/generated/`.

---

## 1. Capturing Console Logs & Page Errors

Capture both `console` messages and uncaught `pageerror` exceptions during interaction, then persist logs and fail on unexpected errors:

```python
from pathlib import Path
from playwright.sync_api import sync_playwright

url = "http://127.0.0.1:5173"  # Replace with your local dev server URL
console_logs = []
console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})

    def handle_console_message(msg):
        entry = f"[{msg.type}] {msg.text}"
        console_logs.append(entry)
        if msg.type == "error":
            console_errors.append(msg.text)
        print(f"Console: {entry}")

    page.on("console", handle_console_message)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto(url)
    page.wait_for_load_state("networkidle")

    # Interact with the page
    page.click("text=Dashboard")
    page.wait_for_timeout(500)

    page.screenshot(path="/tmp/dashboard-check.png", full_page=True)
    browser.close()

log_path = Path("/tmp/webapp-console.log")
log_path.write_text("\n".join(console_logs), encoding="utf-8")
print(f"Captured {len(console_logs)} console messages -> {log_path}")

assert not console_errors, f"Console errors: {console_errors}"
assert not page_errors, f"Uncaught page errors: {page_errors}"
```

---

## 2. Reconnaissance: Discovering Rendered Elements

Inspect buttons, links, and form fields after JavaScript hydration completes before writing brittle selectors:

```python
from playwright.sync_api import sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})

    page.goto("http://127.0.0.1:5173")
    page.wait_for_load_state("networkidle")

    # Discover visible buttons
    buttons = page.locator("button").all()
    print(f"Found {len(buttons)} buttons:")
    for i, button in enumerate(buttons):
        text = button.inner_text().strip() if button.is_visible() else "[hidden]"
        print(f"  [{i}] {text}")

    # Discover links
    links = page.locator("a[href]").all()
    print(f"\nFound {len(links)} links:")
    for link in links[:10]:
        text = link.inner_text().strip()
        href = link.get_attribute("href")
        print(f"  - {text} -> {href}")

    # Discover form inputs
    inputs = page.locator("input, textarea, select").all()
    print(f"\nFound {len(inputs)} input fields:")
    for inp in inputs:
        name = inp.get_attribute("name") or inp.get_attribute("id") or "[unnamed]"
        input_type = inp.get_attribute("type") or "text"
        print(f"  - {name} ({input_type})")

    page.screenshot(path="/tmp/page_discovery.png", full_page=True)
    print("\nScreenshot saved to /tmp/page_discovery.png")
    browser.close()
```

---

## 3. Static HTML Automation (`file://` URL)

Test standalone HTML files directly without spinning up a dev server:

```python
import os
from playwright.sync_api import sync_playwright

html_file_path = os.path.abspath("path/to/your/file.html")
file_url = f"file://{html_file_path}"

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})

    page.goto(file_url)
    page.screenshot(path="/tmp/static_page.png", full_page=True)

    page.click("text=Click Me")
    page.fill("#name", "Test User")
    page.fill("#email", "test@example.com")
    page.click('button[type="submit"]')
    page.wait_for_timeout(500)

    page.screenshot(path="/tmp/after_submit.png", full_page=True)
    browser.close()

print("Static HTML automation completed.")
```
