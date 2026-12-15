// OCV5-1291: Real Chromium regression proof for LiveBrowserStage workbench chrome & takeover flow.
// Mounts the real LiveBrowserStage (with project Tailwind + liveBrowser.css) against a stateful
// loopback HTTP server that issues/revokes exclusive takeover leases and validates click actions.
// Verifies across desktop column widths (320/390/440/520/868) and 320/390/768px touch viewports:
//   1. First canvas click/tap only enters takeover & acquires HTTP lease (0 webpage clicks).
//   2. Second canvas click/tap sends exactly 1 webpage click with the granted lease token.
//   3. After entering takeover, no visible toolbar/dock button overflows or overlaps bounds.
//   4. Unsent plain text in `live-browser-type-input` is cleared after `live-browser-handback-only-btn`
//      and does not linger when re-entering takeover.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";

const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const here = dirname(fileURLToPath(import.meta.url));

const DESKTOP_COLUMN_WIDTHS = [320, 390, 440, 520, 868];
const DRAFT_TEXT = "unsent-browser-note-1291";
const PAGE_URL = "https://arxiv.org/abs/2501.00001";
const PAGE_ORIGIN = "https://arxiv.org";
const PAGE_TITLE = "Sample Paper — arXiv";

/** Build a valid solid 32x18 (16:9) PNG so Chromium decodes naturalWidth/naturalHeight cleanly. */
function makePngBase64(width = 32, height = 18) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 3;
      raw[p] = 236;
      raw[p + 1] = 240;
      raw[p + 2] = 246;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

const FRAME_PNG_BASE64 = makePngBase64(640, 360);

const HARNESS_TSX = `
import { createRoot } from "react-dom/client";
import { LiveBrowserStage } from "../src/components/chat/LiveBrowserStage";
import { ChatInteractionContext } from "../src/components/tool/context";
import { ToastProvider } from "../src/components/ui";
import { createMemoryAuthSession } from "../src/lib/authSession";

declare global {
  interface Window {
    __liveBrowserFixture?: {
      sentChatMessages: string[];
      composerDrafts: string[];
    };
  }
}

const params = new URLSearchParams(window.location.search);
const colWidthRaw = Number(params.get("colWidth") ?? "");
const colWidth = Number.isFinite(colWidthRaw) && colWidthRaw > 0 ? colWidthRaw : null;

const fixture = {
  sentChatMessages: [] as string[],
  composerDrafts: [] as string[],
};
window.__liveBrowserFixture = fixture;

const auth = createMemoryAuthSession(() => {
  throw new Error("Unexpected fixture auth expiration");
}, "live-browser-workbench-fixture-token");

createRoot(document.getElementById("root")!).render(
  <ToastProvider>
    <ChatInteractionContext.Provider
      value={{
        sendUserText: (text: string) => {
          fixture.sentChatMessages.push(text);
          return true;
        },
        busy: false,
        sessionId: "sess-live-browser-workbench",
      }}
    >
      <div
        data-testid="workbench-column"
        style={{
          width: colWidth ? \`\${colWidth}px\` : "100%",
          maxWidth: "100%",
          minWidth: 0,
          boxSizing: "border-box",
          overflowX: "hidden",
        }}
      >
        <LiveBrowserStage
          agentId="main"
          auth={auth}
          running={false}
          suggestedUrl="https://arxiv.org/abs/2501.00001"
          onHandBackToComposer={(draft) => {
            fixture.composerDrafts.push(draft);
          }}
        />
      </div>
    </ChatInteractionContext.Provider>
  </ToastProvider>,
);
`;

async function waitUntil(label, fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`${label}: timed out after ${timeoutMs}ms`);
}

async function bundleAssets(assetDir) {
  await build({
    stdin: {
      contents: HARNESS_TSX,
      resolveDir: here,
      loader: "tsx",
      sourcefile: "live-browser-workbench-harness.tsx",
    },
    bundle: true,
    format: "iife",
    outfile: join(assetDir, "app.js"),
    jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".jpg": "dataurl", ".webp": "dataurl" },
    alias: { "node:crypto": join(here, "stubs/node-crypto.js") },
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": '{"MODE":"production","PROD":true,"DEV":false}',
    },
    logLevel: "warning",
  });

  const entryCss = join(assetDir, "entry.css");
  writeFileSync(
    entryCss,
    [
      `@import ${JSON.stringify(resolve(here, "../src/styles.css"))};`,
      `@import ${JSON.stringify(resolve(here, "../src/components/chat/liveBrowser.css"))};`,
      `@source ${JSON.stringify(join(assetDir, "app.js"))};`,
      "",
    ].join("\n"),
  );
  const entryJs = join(assetDir, "entry.ts");
  writeFileSync(entryJs, `import ${JSON.stringify(entryCss)};\n`);
  const cssDir = join(assetDir, "css-build");
  mkdirSync(cssDir);
  await viteBuild({
    root: join(here, ".."),
    configFile: false,
    logLevel: "silent",
    plugins: [tailwindcss()],
    build: {
      outDir: cssDir, copyPublicDir: false,
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: {
        input: entryJs,
        output: { assetFileNames: "styles[extname]" },
      },
    },
  });
  const builtCss = readdirSync(cssDir).find((name) => name.endsWith(".css"));
  assert.ok(builtCss, "viteBuild must emit a CSS stylesheet");
  writeFileSync(join(assetDir, "styles.css"), readFileSync(join(cssDir, builtCss)));
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

async function startFixtureServer(assetDir) {
  let leaseSeq = 0;
  const state = {
    active: false,
    humanTakeover: false,
    takeoverToken: null,
    actions: [],
    clickActions: [],
    typeActions: [],
    takeoverAcquireCount: 0,
    takeoverReleaseCount: 0,
  };

  const reset = () => {
    state.active = false;
    state.humanTakeover = false;
    state.takeoverToken = null;
    state.actions = [];
    state.clickActions = [];
    state.typeActions = [];
    state.takeoverAcquireCount = 0;
    state.takeoverReleaseCount = 0;
  };

  const buildLivePayload = () => ({
    available: true,
    active: state.active,
    agentBusy: false,
    humanTakeover: state.humanTakeover,
    ...(state.humanTakeover && state.takeoverToken ? { takeoverToken: state.takeoverToken } : {}),
    loading: false,
    url: PAGE_URL,
    origin: PAGE_ORIGIN,
    title: PAGE_TITLE,
    viewport: { width: 1280, height: 720 },
    tabs: [{ index: 0, title: PAGE_TITLE, url: PAGE_URL, active: true }],
    dialog: null,
    imageBase64: FRAME_PNG_BASE64,
    mimeType: "image/png",
    capturedAt: Date.now(),
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        '<!doctype html><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          '<link rel="icon" href="data:,">' +
          '<link rel="stylesheet" href="/styles.css">' +
          '<body class="bg-bg text-fg m-0"><div id="root"></div><script src="/app.js"></script></body>',
      );
      return;
    }

    if (req.method === "GET" && (pathname === "/app.js" || pathname === "/styles.css")) {
      res.writeHead(200, {
        "Content-Type": pathname.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
      });
      res.end(readFileSync(join(assetDir, pathname.slice(1))));
      return;
    }

    // Force deterministic HTTP polling fallback so real HTTP takeover lease & click endpoints execute.
    if (req.method === "POST" && pathname === "/api/agents/main/browser/stream-ticket") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "STREAM_UNAVAILABLE", message: "WS disabled in HTTP fixture" } }));
      return;
    }

    if (req.method === "GET" && pathname === "/api/agents/main/browser/live") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildLivePayload()));
      return;
    }

    if (req.method === "POST" && pathname === "/api/agents/main/browser/action") {
      const payload = await readJsonBody(req);
      state.actions.push(payload);

      if (payload.action === "takeover") {
        if (payload.active === true) {
          state.humanTakeover = true;
          state.takeoverToken = payload.token && payload.token === state.takeoverToken
            ? state.takeoverToken
            : `http-lease-${++leaseSeq}`;
          state.takeoverAcquireCount += 1;
        } else {
          state.humanTakeover = false;
          state.takeoverToken = null;
          state.takeoverReleaseCount += 1;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildLivePayload()));
        return;
      }

      if (payload.action === "click") {
        if (!state.humanTakeover || !state.takeoverToken) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: "TAKEOVER_REQUIRED", message: "请先点击「接管」" } }));
          return;
        }
        state.clickActions.push(payload);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(buildLivePayload()));
        return;
      }

      if (payload.action === "type") {
        state.typeActions.push(payload);
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(buildLivePayload()));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: pathname } }));
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    state,
    reset,
    close: () => new Promise((done) => server.close(done)),
  };
}

async function inspectTakeoverLayout(page) {
  return page.evaluate(() => {
    const col = document.querySelector("[data-testid='workbench-column']");
    const shell = document.querySelector(".lb-shell");
    const toolbar = document.querySelector(".lb-toolbar");
    const address = document.querySelector(".lb-address-form");
    const dock = document.querySelector("[data-testid='live-browser-takeover-dock']");
    const typeForm = dock?.querySelector(".lb-type-form") ?? null;
    if (!col || !shell || !toolbar || !dock) {
      return { missing: { col: !col, shell: !shell, toolbar: !toolbar, dock: !dock } };
    }

    const toBox = (el) => {
      const r = el.getBoundingClientRect();
      return {
        left: Number(r.left.toFixed(2)),
        right: Number(r.right.toFixed(2)),
        top: Number(r.top.toFixed(2)),
        bottom: Number(r.bottom.toFixed(2)),
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
      };
    };

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const labelOf = (el) =>
      el.getAttribute("data-testid") ||
      el.getAttribute("aria-label") ||
      el.textContent?.trim().replace(/\s+/g, " ") ||
      el.className;

    const colRect = toBox(col);
    const shellRect = toBox(shell);
    const toolbarRect = toBox(toolbar);
    const addressRect = address ? toBox(address) : null;
    const typeFormRect = typeForm ? toBox(typeForm) : null;

    const toolbarButtons = [...toolbar.querySelectorAll("button")]
      .filter(isVisible)
      .map((btn) => ({ label: labelOf(btn), testid: btn.getAttribute("data-testid"), rect: toBox(btn) }));

    const dockControls = typeForm
      ? [...typeForm.querySelectorAll("input, button")]
          .filter(isVisible)
          .map((el) => ({ label: labelOf(el), testid: el.getAttribute("data-testid"), rect: toBox(el) }))
      : [];

    const handbackBtn = document.querySelector("[data-testid='live-browser-handback-btn']");
    const handbackOnlyBtn = document.querySelector("[data-testid='live-browser-handback-only-btn']");

    const eps = 1;
    const violations = [];

    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + eps) {
      violations.push(
        `document horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > clientWidth=${document.documentElement.clientWidth}`,
      );
    }
    if (col.scrollWidth > col.clientWidth + eps) {
      violations.push(`column horizontal overflow: scrollWidth=${col.scrollWidth} > clientWidth=${col.clientWidth}`);
    }
    if (shell.scrollWidth > shell.clientWidth + eps) {
      violations.push(`lb-shell horizontal overflow: scrollWidth=${shell.scrollWidth} > clientWidth=${shell.clientWidth}`);
    }
    if (toolbar.scrollWidth > toolbar.clientWidth + eps) {
      violations.push(`lb-toolbar horizontal overflow: scrollWidth=${toolbar.scrollWidth} > clientWidth=${toolbar.clientWidth}`);
    }
    if (shellRect.right > colRect.right + eps) {
      violations.push(`lb-shell right (${shellRect.right}) exceeds column right (${colRect.right})`);
    }
    if (addressRect) {
      if (addressRect.left < toolbarRect.left - eps || addressRect.right > toolbarRect.right + eps) {
        violations.push(
          `lb-address-form [${addressRect.left}..${addressRect.right}] exceeds toolbar [${toolbarRect.left}..${toolbarRect.right}]`,
        );
      }
      if (addressRect.width < 80) {
        violations.push(`lb-address-form width (${addressRect.width}) is squished below 80px`);
      }
    }

    for (const btn of toolbarButtons) {
      const r = btn.rect;
      if (r.left < toolbarRect.left - eps || r.right > toolbarRect.right + eps) {
        violations.push(
          `toolbar button "${btn.label}" [${r.left}..${r.right}] exceeds toolbar [${toolbarRect.left}..${toolbarRect.right}]`,
        );
      }
      if (r.left < shellRect.left - eps || r.right > shellRect.right + eps) {
        violations.push(
          `toolbar button "${btn.label}" [${r.left}..${r.right}] exceeds shell [${shellRect.left}..${shellRect.right}]`,
        );
      }
      if (r.right > colRect.right + eps) {
        violations.push(`toolbar button "${btn.label}" right (${r.right}) exceeds column right (${colRect.right})`);
      }
      if (r.top < toolbarRect.top - eps || r.bottom > toolbarRect.bottom + eps) {
        violations.push(
          `toolbar button "${btn.label}" vertical [${r.top}..${r.bottom}] exceeds toolbar [${toolbarRect.top}..${toolbarRect.bottom}]`,
        );
      }
    }

    for (let i = 0; i < toolbarButtons.length; i += 1) {
      for (let j = i + 1; j < toolbarButtons.length; j += 1) {
        const a = toolbarButtons[i];
        const b = toolbarButtons[j];
        const overlapW = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const overlapH = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (overlapW > eps && overlapH > eps) {
          violations.push(
            `toolbar buttons overlap: "${a.label}" & "${b.label}" (${overlapW.toFixed(1)}x${overlapH.toFixed(1)}px)`,
          );
        }
      }
    }

    for (const [name, el] of [
      ["live-browser-handback-btn", handbackBtn],
      ["live-browser-handback-only-btn", handbackOnlyBtn],
    ]) {
      if (!el || !isVisible(el)) {
        violations.push(`required takeover CTA "${name}" is missing or hidden`);
      } else {
        const r = toBox(el);
        if (r.left < shellRect.left - eps || r.right > shellRect.right + eps || r.right > colRect.right + eps) {
          violations.push(
            `required takeover CTA "${name}" [${r.left}..${r.right}] exceeds shell/column [${shellRect.left}..${Math.min(shellRect.right, colRect.right)}]`,
          );
        }
      }
    }

    if (typeForm && typeForm.scrollWidth > typeForm.clientWidth + eps) {
      violations.push(
        `lb-type-form horizontal overflow: scrollWidth=${typeForm.scrollWidth} > clientWidth=${typeForm.clientWidth}`,
      );
    }
    for (const ctrl of dockControls) {
      const r = ctrl.rect;
      if (r.left < shellRect.left - eps || r.right > shellRect.right + eps || r.right > colRect.right + eps) {
        violations.push(
          `takeover dock control "${ctrl.label}" [${r.left}..${r.right}] exceeds shell/column [${shellRect.left}..${Math.min(shellRect.right, colRect.right)}]`,
        );
      }
    }

    return {
      colRect,
      shellRect,
      toolbarRect,
      typeFormRect,
      toolbarButtonCount: toolbarButtons.length,
      violations,
    };
  });
}

async function pressControl(locator, isTouch, options) {
  if (isTouch) {
    await locator.tap(options);
  } else {
    await locator.click(options);
  }
}

test(
  "OCV5-1291: LiveBrowserStage desktop column widths (320/390/440/520/868) & 320/390/768 touch takeover chrome, click gating, and draft reset",
  { timeout: 180_000 },
  async (t) => {
    const assetDir = mkdtempSync(join(tmpdir(), "oc-live-browser-workbench-"));
    t.after(() => rmSync(assetDir, { recursive: true, force: true }));

    await bundleAssets(assetDir);
    const server = await startFixtureServer(assetDir);
    t.after(() => server.close());

    const browser = await chromium.launch({
      executablePath: resolveBrowserExecutable(),
      headless: true,
      args: ["--no-sandbox"],
    });
    t.after(() => browser.close());

    const scenarios = [
      ...DESKTOP_COLUMN_WIDTHS.map((colWidth) => ({
        name: `desktop column ${colWidth}px`,
        colWidth,
        isTouch: false,
        contextOptions: {
          viewport: { width: 1280, height: 900 },
          isMobile: false,
          hasTouch: false,
          serviceWorkers: "block",
        },
      })),
      ...[320, 390, 768].map((width) => ({
        name: "touch " + width + "px",
        colWidth: null,
        isTouch: true,
        contextOptions: {
          viewport: { width, height: 844 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
          serviceWorkers: "block",
        },
      })),
    ];

    for (const sc of scenarios) {
      await t.test(sc.name, async () => {
        server.reset();
        const context = await browser.newContext(sc.contextOptions);
        const pageErrors = [];
        try {
          const page = await context.newPage();
          page.setDefaultTimeout(10_000);
          page.on("pageerror", (err) => pageErrors.push(err.message));

          await context.route("**/*", (route) => {
            const reqUrl = new URL(route.request().url());
            if (reqUrl.origin !== server.origin) {
              return route.abort("blockedbyclient");
            }
            return route.continue();
          });

          const targetUrl = sc.colWidth ? `${server.origin}/?colWidth=${sc.colWidth}` : `${server.origin}/`;
          await page.goto(targetUrl);

          if (sc.isTouch) {
            assert.equal(
              await page.evaluate(() => window.matchMedia("(hover: none)").matches),
              true,
              "touch scenario must activate (hover: none) media query",
            );
          }

          // The actual initial surface must work without pre-opening a browser or typing a URL.
          const idle = page.getByTestId("live-browser-idle");
          await idle.waitFor();
          const ask = page.getByTestId("live-browser-ask-agent-btn");
          const launch = page.getByTestId("live-browser-launch-input");
          assert.equal(await launch.inputValue(), "");
          // Surface the host just once, in the direct-open link, and name the AI action unambiguously.
          assert.equal(await ask.getAttribute("aria-label"), "交给助手打开 arxiv.org");
          assert.equal(await idle.getByTestId("live-browser-suggested-open").innerText(), "arxiv.org");
          assert.equal((await idle.innerText()).split("arxiv.org").length, 2);
          assert.equal(await idle.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
          const before = await ask.boundingBox();
          const tops = await idle.getByRole("group", { name: "快捷访问" }).getByRole("button")
            .evaluateAll((buttons) => buttons.map((el) => el.getBoundingClientRect().top));
          assert.equal(tops.length, 3);
          assert.equal(new Set(tops).size, 1, "site shortcuts must fit on a single row");
          await launch.fill("对比两款产品并列出来源");
          assert.equal(await idle.getByTestId("live-browser-suggested-open").count(), 0);
          assert.equal(await ask.getAttribute("aria-label"), "交给助手处理");
          const after = await ask.boundingBox();
          assert.ok(before && after && Math.abs(before.x - after.x) < 1 && Math.abs(before.y - after.y) < 1,
            "switching from the suggested page to a typed instruction must not shift the primary button");
          assert.equal(await idle.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
          if (sc.isTouch) await pressControl(ask, true);
          else await launch.press("Enter");
          await page.waitForFunction(() => window.__liveBrowserFixture.sentChatMessages.length > 0);
          const requested = await page.evaluate(() => window.__liveBrowserFixture.sentChatMessages);
          assert.deepEqual(requested, ["请用云端浏览器处理：对比两款产品并列出来源"]);
          assert.equal(server.state.actions.length, 0);
          server.state.active = true;
          await page.reload();

          // Wait for live stage, decoded frame image, and steady HTTP fallback state (no transient reconnecting bar).
          await page.getByTestId("live-browser-active").waitFor();
          const frame = page.getByTestId("live-browser-frame");
          await frame.waitFor();
          await page.waitForFunction(() => {
            const img = document.querySelector("[data-testid='live-browser-frame']");
            return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
          });
          await page.locator("[data-testid='live-browser-status'][data-connection='live']").waitFor();

          assert.equal(await page.getByTestId("live-browser-takeover-dock").count(), 0);
          assert.equal(server.state.humanTakeover, false);
          assert.equal(server.state.clickActions.length, 0);

          // 1) First click/tap on canvas ONLY enters takeover & acquires HTTP lease; must NOT forward webpage click.
          const firstBox = await frame.boundingBox();
          assert.ok(firstBox && firstBox.width > 20 && firstBox.height > 20, "canvas frame must have non-zero bounding box");
          await pressControl(frame, sc.isTouch, {
            position: { x: Math.round(firstBox.width * 0.35), y: Math.round(firstBox.height * 0.45) },
          });
          await page.getByTestId("live-browser-takeover-dock").waitFor();
          await waitUntil("HTTP takeover lease granted", () => server.state.humanTakeover && Boolean(server.state.takeoverToken));
          await page.getByTestId("live-browser-status").filter({ hasText: "独占接管中" }).waitFor();
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
          await page.waitForTimeout(150);

          assert.equal(
            server.state.actions.filter((a) => a.action === "click" || a.action === "dblclick").length,
            0,
            `${sc.name}: first canvas click/tap must only enter takeover and never forward a webpage click`,
          );
          const grantedToken = server.state.takeoverToken;
          assert.ok(grantedToken, "HTTP fixture must issue a takeover lease token");

          // 2) Second click/tap on canvas (at a distinct point so Chromium treats it as a single click, not dblclick)
          // forwards EXACTLY 1 webpage click carrying the granted lease token.
          const secondBox = await frame.boundingBox();
          assert.ok(secondBox && secondBox.width > 20 && secondBox.height > 20, "canvas frame must stay visible after takeover");
          assert.ok(Math.abs(firstBox.y - secondBox.y) < 1,
            sc.name + ": the webpage moved under the pointer during takeover: " + (secondBox.y - firstBox.y));
          assert.ok(Math.abs(firstBox.width - secondBox.width) < 1);
          await pressControl(frame, sc.isTouch, {
            position: { x: Math.round(secondBox.width * 0.65), y: Math.round(secondBox.height * 0.55) },
          });
          await waitUntil("second canvas click forwarded", () => server.state.clickActions.length >= 1);
          await page.waitForTimeout(250);

          assert.equal(
            server.state.clickActions.length,
            1,
            `${sc.name}: second canvas click/tap must forward exactly 1 webpage click`,
          );
          assert.equal(
            server.state.actions.filter((a) => a.action === "dblclick").length,
            0,
            `${sc.name}: second distinct single click/tap must not trigger dblclick`,
          );
          assert.equal(server.state.clickActions[0].action, "click");
          assert.equal(server.state.clickActions[0].normalized, true);
          assert.equal(server.state.clickActions[0].expectedOrigin, PAGE_ORIGIN);
          assert.equal(server.state.clickActions[0].takeoverToken, grantedToken);
          assert.ok(
            server.state.clickActions[0].x > 0 && server.state.clickActions[0].x < 1 &&
              server.state.clickActions[0].y > 0 && server.state.clickActions[0].y < 1,
            `normalized click coordinates must fall within (0, 1): ${JSON.stringify(server.state.clickActions[0])}`,
          );

          // 3) Toolbar & takeover dock button geometry: zero overflow, zero clipping, zero overlap.
          const layout = await inspectTakeoverLayout(page);
          assert.equal(layout.missing, undefined, `required layout elements missing: ${JSON.stringify(layout.missing)}`);
          assert.deepEqual(
            layout.violations,
            [],
            `${sc.name}: takeover chrome layout overflow/overlap detected:\n${layout.violations.join("\n")}`,
          );

          const labelWidth = await page.getByTestId("live-browser-status").locator(".lb-status-text").evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = el.firstChild;
            if (!text || !text.textContent?.startsWith("独占接管中")) throw new Error("missing lease status");
            range.setEnd(text, "独占接管中".length);
            return { available: el.clientWidth, required: range.getBoundingClientRect().width };
          });
          assert.ok(labelWidth.available >= labelWidth.required, "status must show the full control state before truncating the page title");

          const more = page.getByTestId("live-browser-more");
          if ((sc.colWidth ?? sc.contextOptions.viewport.width) <= 440) {
            assert.ok(await more.isVisible());
            await pressControl(more, sc.isTouch);
            const close = page.getByTestId("live-browser-close-btn");
            await close.waitFor();
            assert.ok(await page.getByTestId("live-browser-screenshot-btn").isEnabled());
            await pressControl(close, sc.isTouch);
            await page.getByTestId("live-browser-close-confirm").waitFor();
            await pressControl(page.getByRole("button", { name: "取消", exact: true }), sc.isTouch);
            await page.getByTestId("live-browser-close-confirm").waitFor({ state: "hidden" });
            await pressControl(more, sc.isTouch);
            await close.waitFor({ state: "hidden" });
            assert.ok(server.state.humanTakeover);
            assert.equal(server.state.actions.some((a) => a.action === "close"), false);
          }

          const keyboard = page.getByRole("button", { name: "快捷按键" });
          const pageDown = page.getByRole("button", { name: "下翻" });
          assert.equal(await pageDown.isVisible(), false);
          await pressControl(keyboard, sc.isTouch);
          await pressControl(pageDown, sc.isTouch);
          await waitUntil("exactly one page-down", () => server.state.actions.some((a) => a.action === "press"));
          assert.deepEqual(server.state.actions.filter((a) => a.action === "press").map((a) => a.key), ["PageDown"]);
          await pressControl(keyboard, sc.isTouch);
          assert.equal(await pageDown.isVisible(), false);

          // 4) Unsent plain text in `live-browser-type-input` must not survive `live-browser-handback-only-btn` -> re-takeover.
          const typeInput = page.getByTestId("live-browser-type-input");
          await typeInput.fill(DRAFT_TEXT);
          assert.equal(await typeInput.inputValue(), DRAFT_TEXT);
          assert.equal(server.state.typeActions.length, 0);

          const handbackOnlyBtn = page.getByTestId("live-browser-handback-only-btn");
          await pressControl(handbackOnlyBtn, sc.isTouch);
          await page.getByTestId("live-browser-takeover-dock").waitFor({ state: "detached" });
          await waitUntil(
            "HTTP takeover lease released",
            () => !server.state.humanTakeover && server.state.takeoverReleaseCount >= 1,
          );
          assert.equal(server.state.typeActions.length, 0, "handback-only must not send unsent draft to webpage");

          const fixtureStats = await page.evaluate(() => window.__liveBrowserFixture);
          assert.deepEqual(fixtureStats?.sentChatMessages ?? [], [], "handback-only must not send chat continuation");
          assert.deepEqual(fixtureStats?.composerDrafts ?? [], [], "handback-only must not prefill composer");

          // Re-enter takeover and verify unsent draft is cleared.
          const takeoverBtn = page.getByTestId("live-browser-takeover-btn");
          await pressControl(takeoverBtn, sc.isTouch);
          await page.getByTestId("live-browser-takeover-dock").waitFor();
          await waitUntil("HTTP takeover lease re-granted", () => server.state.humanTakeover && Boolean(server.state.takeoverToken));
          assert.equal(
            await page.getByTestId("live-browser-type-input").inputValue(),
            "",
            `${sc.name}: unsent text in live-browser-type-input must not remain after handback-only and re-takeover`,
          );

          // An ordinary Enter types, never submits a webpage form.
          await typeInput.fill("plain note");
          await typeInput.press("Enter");
          await waitUntil("ordinary text action", () => server.state.typeActions.length === 1);
          assert.equal(server.state.typeActions[0].text, "plain note");
          assert.notEqual(server.state.typeActions[0].submit, true);
          // Point on a frozen frame while holding a lease: release once and only send coordinates + note.
          await pressControl(page.getByTestId("live-browser-point-btn"), sc.isTouch);
          const surface = page.getByTestId("live-browser-point-surface");
          await surface.waitFor();
          await surface.evaluate(async (el) => {
            await el.querySelector("img").decode();
            await Promise.all(el.closest('[role="dialog"]').getAnimations().map((anim) => anim.finished));
          });
          const rect = await surface.boundingBox();
          assert.ok(rect && rect.width >= 100 && rect.height >= 50);
          await pressControl(surface, sc.isTouch); // Real center of the stable surface, not an animating portal.
          await page.getByLabel("对选中位置的要求").fill("解释这一项");
          await pressControl(page.getByTestId("live-browser-point-submit"), sc.isTouch);
          await page.waitForFunction(() => window.__liveBrowserFixture.sentChatMessages.length > 0);
          const messages = await page.evaluate(() => window.__liveBrowserFixture.sentChatMessages);
          assert.equal(messages.length, 1);
          assert.match(messages[0], /横向 50%，纵向 50%.*解释这一项/);
          assert.doesNotMatch(messages[0], /data:image|base64|arxiv|Sample Paper|unsent-browser-note/i);
          assert.equal(server.state.clickActions.length, 1);
          assert.equal(server.state.takeoverReleaseCount, 2);
          assert.equal(server.state.humanTakeover, false);
          assert.deepEqual(pageErrors, [], `${sc.name}: unexpected Chromium pageerror`);
        } finally {
          await context.close();
        }
      });
    }
  },
);
