import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { after as afterAssets, test } from "node:test";
import { buildHarnessPage, serveHarnessPage } from "./harness-page.mjs";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const shotDir = process.env.OC_SHOT_DIR;

test("long user file attachments stay within mobile viewport without overflowing left or causing horizontal scroll", { timeout: 120000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-user-media-overflow-"));
  afterAssets(() => rmSync(dir, { recursive: true, force: true }));
  await buildHarnessPage({ harness: "user-media-overflow-harness.tsx", assetDir: dir });
  const server = await serveHarnessPage(dir);
  const browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(),
    headless: true,
    args: ["--no-sandbox"],
  });

  try {
    for (const width of [375, 390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.goto(server.url);
      await page.getByTestId("signed-file-workbench-preview").first().waitFor();

      if (shotDir) {
        mkdirSync(shotDir, { recursive: true });
        await page.screenshot({ path: join(shotDir, `user-media-${width}.png`), fullPage: true });
      }

      const report = await page.evaluate(() => {
        const col = document.querySelector("[data-testid='viewport-column']");
        const colRect = col.getBoundingClientRect();
        const colStyle = getComputedStyle(col);
        const padLeft = parseFloat(colStyle.paddingLeft);
        const padRight = parseFloat(colStyle.paddingRight);
        const contentLeft = colRect.left + padLeft;
        const contentRight = colRect.right - padRight;

        const measureCase = (testId) => {
          const host = document.querySelector(`[data-testid='${testId}']`);
          const userRow = host.querySelector("[data-testid='user-row']");
          const items = Array.from(
            host.querySelectorAll("a, button, span[title], [data-testid='user-row'] > div:nth-of-type(2) > *"),
          ).filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const rects = items.map((el) => {
            const r = el.getBoundingClientRect();
            return {
              tag: el.tagName,
              text: (el.textContent || "").trim().slice(0, 40),
              left: Math.round(r.left * 10) / 10,
              right: Math.round(r.right * 10) / 10,
              width: Math.round(r.width * 10) / 10,
              scrollOver: el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).textOverflow !== "ellipsis",
            };
          });
          return {
            userRowWidth: userRow ? Math.round(userRow.getBoundingClientRect().width * 10) / 10 : null,
            minLeft: Math.min(...rects.map((r) => r.left)),
            maxRight: Math.max(...rects.map((r) => r.right)),
            anyUnexpectedScrollOver: rects.some((r) => r.scrollOver),
            rects,
          };
        };

        return {
          viewportWidth: window.innerWidth,
          docScrollWidth: document.documentElement.scrollWidth,
          contentLeft: Math.round(contentLeft * 10) / 10,
          contentRight: Math.round(contentRight * 10) / 10,
          signed: measureCase("case-signed"),
          other: measureCase("case-other"),
          short: measureCase("case-short"),
          unsigned: measureCase("case-unsigned-card"),
        };
      });

      assert.ok(
        report.docScrollWidth <= report.viewportWidth + 1,
        `width=${width}: document horizontal overflow scrollWidth=${report.docScrollWidth} > viewport=${report.viewportWidth}`,
      );
      for (const [name, measured] of Object.entries({
        signed: report.signed,
        other: report.other,
        short: report.short,
        unsigned: report.unsigned,
      })) {
        assert.ok(
          measured.minLeft >= report.contentLeft - 1,
          `width=${width} ${name}: overflowed left (minLeft=${measured.minLeft} < contentLeft=${report.contentLeft})`,
        );
        assert.ok(
          measured.maxRight <= report.contentRight + 1,
          `width=${width} ${name}: overflowed right (maxRight=${measured.maxRight} > contentRight=${report.contentRight})`,
        );
        assert.equal(
          measured.anyUnexpectedScrollOver,
          false,
          `width=${width} ${name}: unexpected non-ellipsis horizontal overflow inside element: ${JSON.stringify(measured.rects)}`,
        );
      }

      // Short file attachment in user row should still right-align to the right edge of content column.
      assert.ok(
        Math.abs(report.short.maxRight - report.contentRight) <= 2,
        `width=${width}: short attachment should stay right-aligned (maxRight=${report.short.maxRight}, contentRight=${report.contentRight})`,
      );

      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
