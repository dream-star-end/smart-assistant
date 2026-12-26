// CI 组件级真浏览器冒烟(web-react):esbuild bundle 真实 Composer → 真 Chromium
// 受信点击 → 断言用户可感知的交互契约。
//
// 为什么存在(2026-07-18 附件事故的机制化防复发):
//   「点击添加附件无反应」由 Radix select 同步卸载 Portal 杀死 label 原生激活引入,
//   jsdom 测试恒绿假阴性(label 转发查 ownerDocument / fireEvent 非受信不同步 flush)。
//   本文件把"真浏览器受信事件"前置到 CI:凡动 Composer 等高频交互面,合并前必过。
//
// 用例(每条都是曾经/可能的生产回归形态):
//   T1 点工具条回形针「添加附件」label → filechooser 真实弹出(一级入口,不经「+」菜单);
//   T2 「+」菜单不再含「添加附件」,回形针 label 常驻且点开菜单可关掉;
//   T3 选文件后 chip 出现且非 error 态(onUpload stub → done);
//   T4 file input 结构红线:type=file / 无 accept / 计算样式非 display:none / tabindex=-1
//      (国产内核约束 61de46e2/de16e2be 的真浏览器断言);
//   T5 惰性 user sidecar 在真 viewport 水合为原文，继续保留精确目标与附件、不重放原请求;
//   T6 惰性 Agent tape record 水合为真实 ToolCard，不显示 locator 替身;
//   T7 点「+」→「设定目标」→ 目标对话框弹出(同菜单的第二入口回归对照)。
//   T8 统一时间线上滑零请求，显式点击只取一页，虚拟 remount 不重取;
//   T9 第二次明确点击继续下一不透明 cursor，已加载真实记录仍常驻;
//   T10 真 Virtuoso 归档前插足够多行后仍锁定点击前的真实可见消息;
//   T11 direct-timeline 思考实时展开、完成自动折叠，受信点击后完整正文恢复。
//   T12 单 Agent 卡/团队队员卡/通用 ToolCard 的可见按钮名单恰好等于白名单(冗余原始
//      记录入口回归即红),实际过程仍可见;
//   T13 工具卡头部满足 44px、键盘可展开/折叠，市场长列表可继续加载且移动宽度不溢出。
//   T14 消息反馈弹窗真浏览器焦点陷阱与关闭后焦点归还；
//   T15 活动 turn 中 AskUserQuestion 专用 UI 在移动视口仍可点选并提交;
//   T16/T17 容器网页预览按访问端自动选择移动/桌面、铺满真实可视区，空闲后收起
//      chrome，且独立“…”入口不会吞掉 iframe 页面交互。
//   T18 消息“引用”动作把精确目标送入 Composer，可取消；再次引用后随当前正文发送。
//   T19 真 IndexedDB 多标签陈旧快照不能抹除或复活 exact pending-dispatch journal;
//   T20 预览用例跑完后主 harness 页面仍完好(防 setContent 摧毁共享页面把后续缺席断言变恒真)。
//   T21 及以后的用例不在此重复罗列 —— 一条用例证明什么,以 cases.json 的 proves 为准
//      (两处各写一份必然漂移;下面那条"单一权威"的规则同样约束本注释)。
//
// 用例清单的单一权威是同目录 cases.json:实际执行的 T 编号集合必须 ⊇ 清单,
// 删/漏一条即红(过去删掉任意一段 check() 照样 exit 0)。新增用例必须同步登记。
//
// 跑法:npm run test:browser(web-react 包内);失败截图落 $OC_BROWSER_TEST_ARTIFACTS
// (默认 /tmp)。退出码:0 全过 / 1 断言失败 / 2 环境错误(浏览器缺失等,同样视为门失败)。
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { runCardsAndReplayCoreSuite } from "./suites/cardsAndReplayCore.mjs";
import { runComposerAndTimelineSuite } from "./suites/composerAndTimeline.mjs";
import { runConnectorsPaymentsAndRecoverySuite } from "./suites/connectorsPaymentsAndRecovery.mjs";
import { runDensitySettingsAndLifecycleSuite } from "./suites/densitySettingsAndLifecycle.mjs";
import { runPreviewAndMobileScrollSuite } from "./suites/previewAndMobileScroll.mjs";

// 与 src/components/chat/stickToBottom.ts WHEEL_FENCE_QUIET_MS 同值(run.mjs 不 import TS)。
const WHEEL_QUIET_MS = 200;

const require_ = createRequire(import.meta.url);
const esbuild = require_("esbuild");
const { chromium } = require_("playwright-core");

const HERE = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = process.env.OC_BROWSER_TEST_ARTIFACTS ?? tmpdir();

/**
 * 触控靶下限。设计目标是 44px,但**不能拿 44 去严格比较** `boundingBox()` 的返回值:
 * 它是浏览器布局算出的浮点数,2026-07-26 实测同一个 CSS `height: 44px` 的按钮在连续
 * 三次运行中出现过一次 `43.999996185302734`(其余两次是精确 44),严格 `< 44` 因此会偶发
 * 误报,把真浏览器门变成 flaky 门 —— 而 flaky 门最终会被人忽略,等于没有门。
 * 取 43.5 留半像素容差:任何真实不达标的档位(40 / 36 / 32 / 28px)依然拦得住。
 */
const TOUCH_MIN = 43.5;

// ── bundle ──────────────────────────────────────────────────────────────────
const outDir = mkdtempSync(join(tmpdir(), "oc-browser-tests-"));
// Each run bundles ~50MB here; nothing removed it, and hundreds piled up in /tmp (OCV5-357).
// The exit hook also covers process.exit and uncaught failures.
process.on("exit", () => { rmSync(outDir, { recursive: true, force: true }); });
const bundlePath = join(outDir, "harness.js");
await esbuild.build({
  entryPoints: [join(HERE, "harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: bundlePath,
  jsx: "automatic",
  // MessageRenderer pulls the production Markdown/KaTeX stylesheet graph.
  // This component smoke asserts behavior rather than visual CSS, so keep the
  // real React code while excluding stylesheet/font assets from the IIFE.
  loader: { ".css": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.MODE": '"production"',
  },
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
});

// T13: isolated touch page mounts only the shared real ToolCard fixture.
const toolTouchBundlePath = join(outDir, "tool-touch.js");
await esbuild.build({
  entryPoints: [join(HERE, "tool-touch-harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: toolTouchBundlePath,
  jsx: "automatic",
  loader: { ".css": "empty" },
  define: { "process.env.NODE_ENV": '"production"', "import.meta.env.MODE": '"production"' },
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
});

// T69 only. OC_CHAT_BASELINE swaps MessageRenderer for the pre-fix tree so the
// same fixture can fail on ed8c283f9 and pass on d203d9bf6. The main harness
// stays on the current sources; other cases must not inherit that swap.
const liveUnitsBundlePath = join(outDir, "live-units-viewport.js");
await esbuild.build({
  entryPoints: [join(HERE, "live-units-viewport-harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: liveUnitsBundlePath,
  jsx: "automatic",
  loader: { ".css": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.MODE": '"production"',
  },
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
  plugins: process.env.OC_CHAT_BASELINE
    ? [{
        name: "oc-chat-baseline",
        setup(build) {
          build.onLoad({ filter: /src\/components\/MessageRenderer\.tsx$/ }, (args) => {
            const rel = args.path.slice(args.path.indexOf("packages/web-react/"));
            const contents = execFileSync(
              "git",
              ["show", `${process.env.OC_CHAT_BASELINE}:${rel}`],
              { cwd: join(HERE, "../../.."), encoding: "utf8" },
            );
            return { contents, loader: "tsx" };
          });
        },
      }]
    : [],
});

const previewBundlePath = join(outDir, "preview-harness.js");
await esbuild.build({
  entryPoints: [join(HERE, "preview-harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: previewBundlePath,
  jsx: "automatic",
  loader: { ".css": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.MODE": '"production"',
  },
  plugins: [
    {
      name: "container-preview-ready-stub",
      setup(build) {
        build.onResolve({ filter: /useContainerPreview$/ }, () => ({
          path: join(HERE, "stubs", "useContainerPreview.ts"),
        }));
      },
    },
  ],
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
});

// 移动整页(T25)也要独立页面:主 harness 的脚手架 CSS 盖掉了 #root 的全屏定位与
// body 的 overflow:hidden,在那上面问"整页横向溢出"只会量到别人的挂载根。
const mobileBundlePath = join(outDir, "mobile-harness.js");
await esbuild.build({
  entryPoints: [join(HERE, "mobile-harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: mobileBundlePath,
  jsx: "automatic",
  loader: { ".css": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.MODE": '"production"',
  },
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
});
const paymentBundlePath = join(outDir, "payment-harness.js");
await esbuild.build({
  entryPoints: [join(HERE, "payment-harness.tsx")],
  bundle: true,
  format: "iife",
  outfile: paymentBundlePath,
  jsx: "automatic",
  loader: { ".css": "empty" },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.env.MODE": '"production"',
  },
  alias: { "node:crypto": join(HERE, "stubs", "node-crypto.js") },
  logLevel: "silent",
});
const previewCssDir = join(outDir, "preview-css");
await viteBuild({
  root: join(HERE, ".."),
  configFile: false,
  logLevel: "silent",
  plugins: [tailwindcss()],
  build: {
    outDir: previewCssDir,
    emptyOutDir: true,
    cssCodeSplit: false,
    rollupOptions: {
      input: join(HERE, "preview-styles.ts"),
      output: {
        entryFileNames: "preview-styles.js",
        assetFileNames: "preview-styles[extname]",
      },
    },
  },
});
const previewCssFile = readdirSync(previewCssDir).find((name) => name.endsWith(".css"));
if (!previewCssFile) throw new Error("browser-tests: 预览 production CSS 构建失败");
// 单一 CSS 权威:两个 harness 都注入同一份 tailwind + src/styles.css 的 production 产物。
// 手写同义副本已删除 —— 副本让真实规则(.sr-only / .chat-scroll-area{overflow-anchor:none}
// / .min-h-11)被删掉后门依然全绿(2026-07-26 审计实锤:删 styles.css 的
// .chat-scroll-area 规则,T8 照过)。现在 T4/T8/T13 断言的就是线上那份 CSS。
const productionCss = readFileSync(join(previewCssDir, previewCssFile), "utf8");
const liveUnitsHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${productionCss}</style><style>
  html,body{margin:0;overflow:auto;height:auto}
  .timeline-scroll-probe{height:240px;width:720px;overflow-y:auto;position:relative;border:1px solid #ccc;scrollbar-gutter:stable}
  .live-units-case{margin:8px 0}
</style></head><body><div id="live-units-viewport-root"></div><script>${readFileSync(liveUnitsBundlePath, "utf8")}</script></body></html>`;
const previewHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${productionCss}</style></head><body><div id="root"></div><script>${readFileSync(previewBundlePath, "utf8")}</script></body></html>`;
// 移动整页(T25):与线上 index.html 同构 —— 同一份 production CSS、同一条 viewport meta、
// 单一 #root 挂载点,**零测试脚手架样式**(加一条覆盖就等于把被测的布局改掉了)。
const mobileHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${productionCss}</style></head><body><div id="root"></div><script>${readFileSync(mobileBundlePath, "utf8")}</script></body></html>`;
const paymentHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>${productionCss}</style></head><body><div id="root"></div><script>${readFileSync(paymentBundlePath, "utf8")}</script></body></html>`;

// 主 harness = production CSS + 测试脚手架。脚手架放在 production CSS 之后。
// 唯一被脚手架遮蔽的生产规则是 #root 的全屏 fixed 定位与 body 的 overflow:hidden ——
// 本 harness 把 12 个挂载根平铺在 body 上,而线上 #root{position:fixed;inset:0} 是
// 单挂载点应用壳,会盖住其余全部根节点(点击一律被 #root 拦截)。这两条与被断言的
// 三条真实规则(.sr-only / .chat-scroll-area{overflow-anchor:none} / .min-h-11)
// 无交集,遮蔽范围必须保持最小,新增覆盖前先确认不碰任何被断言的选择器。
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${productionCss}</style><style>
  html,body{margin:0;overflow:auto;height:auto}
  #root{position:static;height:auto;overflow:visible}
  .timeline-scroll-probe{height:360px;width:640px;overflow-y:auto;position:relative;border:1px solid #ccc;scrollbar-gutter:stable}
  #timeline-archive-root .chat-virtual-item{min-height:40px}
  #timeline-paint-anchor-root .timeline-scroll-probe{height:400px}
  #timeline-paint-anchor-root [data-chat-virtual-key*="paint-short"]{min-height:80px}
  #timeline-paint-anchor-root [data-chat-virtual-key*="paint-tall"]{min-height:420px}
  #timeline-estimate-anchor-root .chat-timeline-row{min-height:420px}
</style></head><body><div id="root"></div><div id="timeline-user-root"></div><div id="timeline-agent-root"></div><div id="timeline-thinking-root"></div><div id="timeline-replay-root"></div><div id="cold-start-queue-root"></div><div id="chat-entry-ux-root"></div><div id="timeline-scroll-root"></div><div id="timeline-archive-root"></div><div id="timeline-paint-anchor-root"></div><div id="timeline-estimate-anchor-root"></div><div id="hud-refresh-root"></div><div id="process-card-owner-root"></div><div id="single-agent-card-root"></div><div id="team-agent-card-root"></div><div id="tool-card-polish-root"></div><div id="interrupted-tool-status-root"></div><div id="feedback-root"></div><div id="message-quote-root"></div><div id="error-ux-root"></div><div id="stopped-turn-root"></div><div id="ask-question-root"></div><div id="model-selector-root"></div><div id="markdown-rich-root"></div><div id="media-task-root"></div><div id="connectors-root"></div><div id="memory-report-root"></div><div id="community-tutorial-root"></div><div id="codex-density-root"></div><div id="settings-shell-root"></div><div id="unread-request-root"></div><script>${readFileSync(bundlePath, "utf8")}</script></body></html>`;

const toolTouchHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${productionCss}</style></head><body><div id="tool-card-polish-root"></div><script>${readFileSync(toolTouchBundlePath, "utf8")}</script></body></html>`;

// ── drive ───────────────────────────────────────────────────────────────────
let browser;
try {
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
} catch (err) {
  console.error(`browser-tests: 环境错误(浏览器不可用): ${err.message}`);
  process.exit(2);
}

const page = await browser.newPage();
const DEFAULT_VIEWPORT = page.viewportSize();
const weiboWorkerSource = readFileSync(
  join(HERE, "..", "..", "commercial", "src", "plugins", "weiboWorkerSource.ts"),
  "utf8",
);
function readWeiboWorkerRegex(name) {
  const match = new RegExp(`const ${name} = /(.+)/([a-z]*);?`).exec(weiboWorkerSource);
  if (!match) throw new Error(`browser-tests: 找不到微博 worker 正则 ${name}`);
  return { source: match[1], flags: match[2] };
}

// 运行时异常收口:pageerror(未捕获异常/unhandledrejection)与 console.error 同等 fail。
// 只监听 pageerror 会漏掉 React key 警告、Radix a11y 报错、受控/非受控切换、被
// ErrorBoundary 吞掉的渲染异常 —— 那些全部只走 console.error。按用例归属(check()
// 记起止),否则末尾一次性报错定位不到是谁引入的。
const runtimeErrors = [];
let currentCase = "(harness boot)";
function watchRuntimeErrors(target, label) {
  target.on("pageerror", (err) => {
    runtimeErrors.push({ case: currentCase, surface: label, kind: "pageerror", message: String(err) });
  });
  target.on("console", (msg) => {
    if (msg.type() !== "error") return;
    runtimeErrors.push({ case: currentCase, surface: label, kind: "console.error", message: msg.text() });
  });
}
function formatRuntimeErrors(entries) {
  return entries
    .map((e) => `[${e.surface}/${e.kind}] ${e.message}`.replaceAll("\n", "\n    "))
    .join("\n  ");
}
watchRuntimeErrors(page, "main");

const harnessUrl = "http://127.0.0.1/__openclaude_browser_tests__";
// 静态资源自服务:注入的 production CSS 里 @font-face 指向 vite 产物(Inter 变量字体)。
// 不服务它们就会打到 127.0.0.1:80 → ERR_CONNECTION_REFUSED → 被上面的 console.error
// 门判红,而那是 harness 缺资源不是产品缺陷。按 basename 回源到构建目录;**未登记的
// 外部请求一律 404**(不 abort、不放行),让真正的意外外联仍然以 console.error 变红。
const ASSET_MIME = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
const PUBLIC_ASSET_DIR = resolve(HERE, "..", "public");
// Only the four bundled illustrations, never arbitrary files or remote URLs.
const memoryGardenAssets = new Set(["book", "heart", "notes", "folder"].map((name) => `/memory-garden/${name}.webp`));
// 组件真实发出的遥测信标(succeeded 级 UX 事件也走这个出口)。harness 没有后端,
// 显式 204 挡掉;不 stub 就会 404 → console.error → 用例被自己的埋点判红。
const STUBBED_ENDPOINTS = new Set(["/api/client-errors"]);
let unreadMarkReadRequests = 0;
const serveBuiltAsset = (route, request) => {
  const url = new URL(request.url());
  if (url.pathname === "/api/sessions/unread-browser/read" && request.method() === "POST") {
    unreadMarkReadRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, updated: 1 }),
    });
  }
  if (STUBBED_ENDPOINTS.has(url.pathname)) {
    return route.fulfill({ status: 204, contentType: "text/plain", body: "" });
  }
  const name = url.pathname.split("/").pop() ?? "";
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
  const file = join(previewCssDir, name);
  if (name && ASSET_MIME[ext] && existsSync(file)) {
    return route.fulfill({ status: 200, contentType: ASSET_MIME[ext], body: readFileSync(file) });
  }
  const gardenImage = request.method() === "GET" && url.origin === new URL(harnessUrl).origin &&
    memoryGardenAssets.has(url.pathname);
  if ((gardenImage || url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) && ASSET_MIME[ext]) {
    const publicFile = resolve(PUBLIC_ASSET_DIR, `.${url.pathname}`);
    if (publicFile.startsWith(`${PUBLIC_ASSET_DIR}/`) && existsSync(publicFile)) {
      return route.fulfill({ status: 200, contentType: ASSET_MIME[ext], body: readFileSync(publicFile) });
    }
  }
  console.error(`[browser-tests] 未登记的外部请求(已 404): ${request.url()}`);
  return route.fulfill({ status: 404, contentType: "text/plain", body: "not a browser-tests asset" });
};
// 先注册 catch-all,再注册 harness 页:playwright 后注册者优先,harness URL 命中专用处理。
await page.route("**/*", serveBuiltAsset);
await page.route("**/api/marketplace/my-publishes", (route, request) => {
  if (request.method() !== "GET") return route.fallback();
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ publishes: [] }),
  });
});
await page.route("**/api/agents", (route, request) => {
  if (request.method() !== "GET") return route.fallback();
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    // T34 is the ordinary main-memory scenario, without an identity registration.
    body: JSON.stringify({ agents: [{ id: "main", name: "全能助手" }], default: "main" }),
  });
});
let autoDreamReportRequests = 0;
await page.route("**/api/agents/main/**", (route, request) => {
  const url = new URL(request.url());
  if (url.pathname === "/api/agents/main/memory/memory" && request.method() === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ kind: "index", text: "", files: [], version: "browser-memory-v1" }),
    });
  }
  if (url.pathname === "/api/agents/main/memory/archive" && request.method() === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [] }),
    });
  }
  if (url.pathname === "/api/agents/main/auto-dream-report" && request.method() === "GET") {
    autoDreamReportRequests += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "failed",
        mode: "optimizer_v2",
        pendingSessions: 5,
        lastReport: {
          status: "failed",
          finishedAt: "2026-08-08T00:00:00.000Z",
          sessionsReviewed: 5,
          summary: "本次整理未完成，没有改动记忆。",
          created: [],
          updated: [],
          deleted: [],
        },
      }),
    });
  }
  return route.fulfill({
    status: 404,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "NOT_FOUND" } }),
  });
});
let browserMediaCanceled = false;
await page.route("**/api/media-generation/**", (route, request) => {
  const url = new URL(request.url());
  if (url.pathname === "/api/media-generation/capabilities") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ available: true }) });
  }
  if (url.pathname === "/api/media-generation/jobs" && request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      jobs: [{
        id: "33333333-3333-4333-8333-333333333333",
        requestId: "browser-media-request",
        kind: "h3_generate",
        resourceClass: "gpu-h3",
        status: browserMediaCanceled ? "canceled" : "queued",
        phase: browserMediaCanceled ? "canceled" : "queued",
        prompt: "BROWSER_MEDIA_TASK",
        sessionId: null,
        projectId: null,
        projectShotId: null,
        currentStep: null,
        totalSteps: 20,
        queuePosition: browserMediaCanceled ? null : 2,
        resultUrl: null,
        resultSha256: null,
        resultSize: null,
        errorCode: null,
        errorMessage: null,
        createdAt: "2026-08-05T00:00:00.000Z",
        updatedAt: browserMediaCanceled ? "2026-08-05T00:00:01.000Z" : "2026-08-05T00:00:00.000Z",
      }],
      nextCursor: null,
    }) });
  }
  if (url.pathname === "/api/media-generation/projects" && request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ projects: [], nextCursor: null }) });
  }
  if (url.pathname.endsWith("/cancel") && request.method() === "POST") {
    browserMediaCanceled = true;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ job: {
      id: "33333333-3333-4333-8333-333333333333", requestId: "browser-media-request",
      kind: "h3_generate", resourceClass: "gpu-h3", status: "canceled", phase: "canceled",
      prompt: "BROWSER_MEDIA_TASK", createdAt: "2026-08-05T00:00:00.000Z", updatedAt: "2026-08-05T00:00:01.000Z",
    } }) });
  }
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) });
});
const weiboRelinkHttp = { starts: [], accountDeletes: [] };
await page.route("**/api/connectors**", (route, request) => {
  const url = new URL(request.url());
  if (url.pathname === "/api/connectors") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ providers: [], connections: [] }) });
  }
  if (url.pathname === "/api/connectors/declarative/management") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ connectors: [], connections: [] }) });
  }
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) });
});
await page.route("**/api/mcp/servers", (route, request) => {
  if (request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ servers: [] }) });
  }
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) });
});
const weiboSetupView = {
  sessionId: "38383838-3838-4838-8838-383838383838",
  status: "waiting_for_scan",
  phase: "generating_qr",
  qrReady: false,
  createdAt: "2026-08-08T00:00:00.000Z",
  expiresAt: "2026-08-08T00:04:00.000Z",
};
const communityTutorialHttp = { submissions: [] };
const communityTutorialSummary = {
  id: "7",
  title: "BROWSER_COMMUNITY_TUTORIAL",
  summary: "一份用于真浏览器验证的社区共建教程摘要。",
  category: "coding",
  authorName: "浏览器作者",
  publishedAt: "2026-08-12T08:00:00.000Z",
};
await page.route("**/api/tutorials**", (route, request) => {
  const url = new URL(request.url());
  if (url.pathname === "/api/tutorials" && request.method() === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ tutorials: [communityTutorialSummary], nextCursor: null }),
    });
  }
  if (url.pathname === "/api/tutorials/7" && request.method() === "GET") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ tutorial: {
        ...communityTutorialSummary,
        bodyMarkdown: [
          "# BROWSER_COMMUNITY_DETAIL",
          "",
          "![BROWSER_REMOTE_TRACKER](https://tracker.invalid/community.png)",
          "",
          "```htmlpreview",
          "<script>window.__communityTutorialScriptRan = true</script><p>unsafe preview</p>",
          "```",
        ].join("\n"),
      } }),
    });
  }
  if (url.pathname === "/api/tutorials" && request.method() === "POST") {
    communityTutorialHttp.submissions.push(JSON.parse(request.postData() ?? "null"));
    return route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ tutorial: {
        id: "8",
        status: "pending",
        createdAt: "2026-08-12T09:00:00.000Z",
      } }),
    });
  }
  if (url.pathname === "/api/tutorials/mine" && request.method() === "GET") {
    const draft = communityTutorialHttp.submissions.at(-1);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tutorials: draft ? [{
          id: "8",
          ...draft,
          status: "pending",
          reviewNote: null,
          createdAt: "2026-08-12T09:00:00.000Z",
          updatedAt: "2026-08-12T09:00:00.000Z",
          publishedAt: null,
        }] : [],
        nextCursor: null,
      }),
    });
  }
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) });
});
await page.route("**/api/plugins/**", (route, request) => {
  const url = new URL(request.url());
  // 本机插件清单（OCV5-383）：本 harness 不带基线插件。
  if (url.pathname === "/api/plugins/local" && request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ plugins: [] }) });
  }
  if (url.pathname === "/api/plugins/management" && request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      catalog: [{
        versionId: "301", slug: "weibo", pluginType: "managed-browser", label: "微博",
        description: "通过受管浏览器读取微博", accountMode: "required",
        actions: [{ id: "list_home_posts", description: "读取首页微博", readOnly: true }],
        installed: true, installedVersion: "1.2.0", latestVersionId: "301",
        latestVersion: "1.2.0", installedCurrent: true, updateAvailable: false, available: true,
      }],
      accounts: [{
        id: "902", provider: "weibo", pluginType: "managed-browser", displayName: "我的微博",
        accountHint: "微博扫码账号", status: "active", versionId: "301", executable: true,
        actions: [{ id: "list_home_posts", description: "读取首页微博", readOnly: true }],
        writeControl: {
          available: true, enabled: true, disclaimerVersion: 2, acceptedVersion: 2,
          acceptedAt: "2026-08-08T00:00:00.000Z", disclaimerText: "微博写入免责声明",
          preapproval: {
            available: true, enabled: true, disclaimerVersion: 1, acceptedVersion: 1,
            acceptedAt: "2026-08-08T00:00:00.000Z", disclaimerText: "微博免逐次确认免责声明",
          },
        },
      }],
    }) });
  }
  if (url.pathname === "/api/plugins/weibo/setup" && request.method() === "POST") {
    weiboRelinkHttp.starts.push(JSON.parse(request.postData() ?? "null"));
    return route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify(weiboSetupView) });
  }
  if (url.pathname === `/api/plugins/weibo/setup/${weiboSetupView.sessionId}` && request.method() === "GET") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(weiboSetupView) });
  }
  if (url.pathname === `/api/plugins/weibo/setup/${weiboSetupView.sessionId}` && request.method() === "DELETE") {
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      ...weiboSetupView, status: "cancelled", phase: "cancelled",
    }) });
  }
  if (/^\/api\/plugins\/accounts\/\d+$/.test(url.pathname) && request.method() === "DELETE") {
    weiboRelinkHttp.accountDeletes.push(url.pathname);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "revoked" }) });
  }
  return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: { code: "NOT_FOUND" } }) });
});
// 插件启用开关读偏好（OCV5-383）：全部启用。
await page.route("**/api/me/preferences", (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ prefs: {} }) }));
// OCV5-840 / OCV5-1007: MemoryAutomationModal 拉取上下文健康体检报告（含 ?scope=memory），harness 返回空健康态防 404 console.error。
await page.route("**/api/agents/*/context-health**", (route) =>
  route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ agentId: "main", generatedAt: "2026-11-22T00:00:00.000Z", status: "healthy", totalBytes: 0, reclaimableBytes: 0, slots: [], summary: { coreMemoryCount: 0, coreMemoryBytes: 0, coreMemoryIndexBytes: 0, expiredMemoryCount: 0, oversizedMemoryCount: 0, activeSkillCount: 0, activeSkillBytes: 0, coldSkillCount: 0, oversizedSkillCount: 0, skillHistoryCount: 0, skillHistoryBytes: 0, claudeMdBytes: 0, userMdBytes: 0, archivalCount: 0, archivalBytes: 0, staleArchivalCount: 0, archivedMemoryCount: 0, archivedSkillCount: 0 }, slimCandidates: [] }) }));
await page.route(harnessUrl, (route) => route.fulfill({
  status: 200,
  contentType: "text/html",
  body: html,
}));
await page.goto(harnessUrl);

// Fail at the original startup error, before per-case accounting can consume it.
// These synchronous exports are registered only after the real harness initializes.
const bootEntries = await page.evaluate(() => ({
  paint: typeof window.__mountPaintProbes,
  ask: typeof window.__mountAskQuestion,
  replay: typeof window.__replayFixture,
}));
if (runtimeErrors.length > 0 ||
    bootEntries.paint !== "function" || bootEntries.ask !== "function" ||
    bootEntries.replay !== "object") {
  console.error(`not ok - harness initialization failed: ${JSON.stringify(bootEntries)}\n  ${formatRuntimeErrors(runtimeErrors)}`);
  await browser.close();
  process.exit(1);
}

// 像素锚定用例(T8/T10)用 boundingBox() 取视口坐标做 before/after 比较。点击"加载更早
// 历史"时 playwright 可能顺带滚动**整页**(harness 把 12 个挂载根平铺在 body 上),
// 那 500px 的页面位移会被算进"锚点跳动",与被测的容器内锚定不变量无关 → 假红。
// 这里把文档滚动位置钉回点击前的值再测量,断言语义(≤2px)一字不改。
async function pinPageScroll(target) {
  const before = await target.evaluate(() => document.scrollingElement?.scrollTop ?? 0);
  return async () => {
    await target.evaluate((y) => {
      if (document.scrollingElement) document.scrollingElement.scrollTop = y;
    }, before);
  };
}

// 用例清单门:实际执行的 T 编号集合必须 ⊇ cases.json。删掉任意一段 check() 就变红。
const CASE_MANIFEST = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
if (CASE_MANIFEST.schema !== 1) throw new Error("browser-tests: cases.json schema 必须为 1");
const expectedCaseIds = CASE_MANIFEST.cases.map((c) => c.id);
if (expectedCaseIds.length === 0) throw new Error("browser-tests: cases.json 不得为空");
const executedCaseIds = new Set();

let failed = 0;
let caseIndex = 0;
let reportedErrorCount = 0;
let screenshotPage = page;
async function check(name, fn) {
  caseIndex += 1;
  const id = /^(T\d+)\s/.exec(name)?.[1];
  const problems = [];
  if (!id) problems.push(`用例标题缺少 T 编号前缀(清单门无法归属): ${name}`);
  else if (executedCaseIds.has(id)) problems.push(`用例编号重复: ${id}`);
  else if (!expectedCaseIds.includes(id)) problems.push(`用例 ${id} 不在 cases.json 清单内(新增用例必须同步登记)`);
  if (id) executedCaseIds.add(id);

  currentCase = name;
  const errorsBefore = runtimeErrors.length;
  try {
    await fn();
  } catch (err) {
    problems.push(String(err?.message ?? err));
  }
  const introduced = runtimeErrors.slice(errorsBefore);
  reportedErrorCount = runtimeErrors.length;
  if (introduced.length > 0) {
    problems.push(`本用例期间出现 ${introduced.length} 条运行时错误:\n  ${formatRuntimeErrors(introduced)}`);
  }
  if (problems.length === 0) {
    console.log(`ok ${caseIndex} - ${name}`);
    return;
  }
  failed += 1;
  console.error(`not ok ${caseIndex} - ${name}\n  ${problems.join("\n  ").replaceAll("\n", "\n  ")}`);
  const shot = join(ARTIFACTS, `browser-test-fail-${caseIndex}.png`);
  try {
    await screenshotPage.screenshot({ path: shot, fullPage: true });
    console.error(`  screenshot: ${shot}`);
  } catch {}
}

const primaryComposer = page.locator("#root");
const plusButton = primaryComposer.getByRole("button", { name: "更多选项" });
// 附件已是工具条一级 <label htmlFor>，禁止再点「+」菜单里的「添加附件」。
const attachLabel = primaryComposer.locator('label[aria-label="添加附件"]');

const replayRoot = page.locator("#timeline-replay-root");
// 断言常量的单一权威是 fixtures/turnReplay.ts(TS,进 harness bundle);run.mjs 从页面
// 读回,避免同一批标记在 .mjs 里再写一份副本(副本一旦漂移,门就变成自说自话)。
const replayFixture = await page.evaluate(() => window.__replayFixture);
const replayMarkers = replayFixture.markers;
const EXPECTED_TIMELINE_ROLES = replayFixture.expectedRoles;

/** 轮询而非 sleep:只放宽"什么时候读",不放宽"读到什么"。 */
async function waitForReplay(predicate, describe, timeout = 4000) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    last = await page.evaluate(() => ({
      sending: window.__replay.sending,
      rows: window.__replay.rows,
      keys: Array.from(
        document.querySelectorAll("#timeline-replay-root [data-chat-virtual-key]"),
      ).map((node) => node.getAttribute("data-chat-virtual-key")),
    }));
    if (predicate(last)) return last;
    if (Date.now() >= deadline) {
      throw new Error(`${describe};最后一次观测=${JSON.stringify(last)}`);
    }
    await page.waitForTimeout(25);
  }
}


const CASE_TITLES = {
  T1: "T1 点工具条回形针「添加附件」→ filechooser 真实弹出",
  T2: "T2 「+」菜单不再含「添加附件」且不常驻挡住输入区",
  T3: "T3 选文件后 chip 出现且非 error 态(stub 上传 → done)",
  T4: "T4 file input 结构红线:type=file/无 accept/非 display:none/tabindex=-1",
  T5: "T5 惰性 user sidecar 水合后继续保留精确目标与附件",
  T6: "T6 惰性 Agent tape record 水合为真实 ToolCard",
  T7: "T7 点「+」→「会话目标」→ 激活目标草稿标签且可取消",
  T8: "T8 上滑零请求，点击只取一页、像素锚定且 remount 不重取",
  T9: "T9 再次上滑仍零请求，第二次点击才继续下一 cursor",
  T10: "T10 归档前插跨出虚拟挂载区仍保持原消息像素位置",
  T11: "T11 direct-timeline 思考完成后自动折叠且可完整展开",
  T12: "T12 Agent 卡按钮名单恰好为白名单(无冗余原始记录入口)且真实过程可见",
  T13: "T13 工具卡触控尺寸、键盘交互、渐进列表与移动宽度",
  T14: "T14 消息反馈弹窗关闭后把焦点还给原消息动作",
  T15: "T15 活动 turn 中专用 Ask UI 在移动端可点选并提交",
  T16: "T16 移动全屏预览空闲收起控件且不吞页面触控",
  T17: "T17 PC 全屏预览空闲收起控件且可按需恢复",
  T18: "T18 点助手“引用”→预览可取消→再次引用后随正文发送",
  T19: "T19 真 IndexedDB 多标签陈旧快照不抹除/复活发送日志",
  T20: "T20 预览用例结束后主 harness 页面未被摧毁",
  T21: "T21 真 WS 帧驱动真时间线:条目顺序、工具卡内容、思考折叠、终态清发送",
  T22: "T22 Enter 发送 / Shift+Enter 换行 / IME 组合中回车不误发",
  T23: "T23 顶栏切模型:受信点选生效并回显,降级模型点不动",
  T24: "T24 mermaid 有效语法真出 SVG、半截语法回退可读源码不白屏",
  T25: "T25 390×844 整页:顶栏入口不被挤出、宽正文不被裁、发送区可用",
  T26: "T26 微博标准登录页二维码与普通验证码标签共存时不被误判挑战",
  T27: "T27 输入框粘贴 PNG 直接上传为图片附件",
  T28: "T28 iPhone 支付跳 mobile_url，微信 WebView 不误导航",
  T29: "T29 自动恢复统一显示模型繁忙正在重试；重试成功保持实时可见",
  T30: "T30 视频任务中心持久排队、实时进度与跨 worker 取消终态",
  T31: "T31 journal page1→WS N→page2(N)：已响应思考/工具/正文各恰好一次",
  T32: "T32 durable error replay：用户 Stop 不上报，历史非尾错误不触发同步循环",
  T33: "T33 当前微博账号重新扫码登录不会先解绑旧连接",
  T34: "T34 全面优化模式隐藏不会再更新的旧版梦境失败回执",
  T35: "T35 Composer 是唯一 Stop 入口，停止结算中原按钮禁用且不重复提交",
  T36: "T36 被中断历史子任务显示已取消，实时未完成子任务仍运行中",
  T37: "T37 新会话草稿与历史加载反馈：连续新建不增行，部分内容加载不中断可见性",
  T38: "T38 社区教程真浏览器：公开阅读只读，用户投稿进入待审核且移动端不横溢",
  T39: "T39 刷新跨容器代际恢复：旧高游标不再吞掉新容器实时内容",
  T40: "T40 390px 失败轮只有一个保留原任务上下文的继续出口",
  T41: "T41 Codex 密度 token：Composer/ToolCard/Sidebar 在 1440 与 390 明暗主题成立",
  T42: "T42 设置壳 390 单列可切各分区（含内嵌记忆）、1440 竖导航 228px、默认关闭不盖 harness",
  T43: "T43 移动端首次上滑立即解除贴底，内容再长不回弹",
  T44: "T44 当前会话 unread=false 回执前的流式刷新只发送一次 mark-read",
  T45: "T45 中断 turn 刷新后仍显示 requestId/积分，空窗给出过程占位",
  T46: "T46 Codex 等待用户回答保持人类等待态，不显示模型卡住或自动免单",
  T47: "T47 编程助手官方教程路由不再回落到故障 Ark 模型",
  T48: "T48 引擎冷启动阶段显示准备中文案，首内容清除且终态不粘",
  T49: "T49 Phase-A unpublished 后空 live-units reset 仍保留思考/工具/计划",
  T50: "T50 persist 后用户气泡只显示原文，不含论文任务系统提示",
  T51: "T51 Weibo 错误码提示重新扫码且图文失败建议纯文字",
  T52: "T52 follow→unfollow 画窗从尾窗切换时锚点不跳",
  T53: "T53 继续上滑画窗滑动时锚点不跳",
  T54: "T54 短会话滚入时 200px 估高变真实高度不把内容推底",
  T55: "T55 Phase-B deferred agent-group 后空 live-units reset 仍保留委派过程行",
  T56: "T56 同 owner 两段 thinking 被 tool 隔开不合并",
  T57: "T57 permission 在 live-units shadow 投影中保留",
  T58: "T58 双槽/乱序 epoch/四入口 shadow 采样",
  T59: "T59 Phase-A unpublished 后交错 live assistant 段仍保持 thinking/正文1/tool/正文2",
  T60: "T60 离底后新追加的 user 行立刻进入画窗而非落入底 spacer",
  T61: "T61 刷新后 HUD 仍钉住且畸形 agent-group 只落 MessageBoundary 邻居仍在",
  T62: "T62 Phase-A fallback 与最后一段 live 正文同 id 时最后一段正文不闪没",
  T63: "T63 滚轮连续上滑期间 controller 不写 scrollTop，无回弹，松开后也不补写",
  T64: "T64 Phase-B 同 id deferred 空壳到达时最后一段正文不再次闪没",
  T65: "T65 上滑与底部占位收起合并进同一 scroll 事件时不被当成 clamp，追加内容不回底",
  T66: "T66 回到底部按钮不参与滚动几何：滚轮回底时 following 只翻一次、无 clamp 回弹、按钮只切可见",
  T67: "T67 过程卡越过所属 user 的坏序经 merge/restore 自愈且 MessageList 红绿对照",
  T68: "T68 390px 触屏:助手一击复制原文，更多菜单默认关闭且纯文本复制完整，用户动作可展开",
  T69: "T69 贴底补更早过程步骤时已渲染锚点不位移，离底保持锚点，上滑后不恢复跟随",
  T70: "T70 empty thinking clears engine starting and shows deep thinking",
  T71: "T71 INC-20261015-LIVE-FENCE-TRIM-REPLAY: a long answer replayed after a cursor reset is shown once",
  T72: "T72 INC-20261015-RESUME-REPLAY-LAG: a completion inside the reload replay backlog settles at once and syncs history",
  T73: "T73 INC-20261015-COLDSTART-QUEUED-THINKING: a queued message shows the connection state until the server admits it",
  T74: "T74 stale engine starting after resume shows an honest label; detached snapshot then live frame",
};

const suiteCtx = {
  CASE_TITLES,
  WHEEL_QUIET_MS,
  TOUCH_MIN,
  outDir,
  liveUnitsHtml,
  previewHtml,
  mobileHtml,
  paymentHtml,
  toolTouchHtml,
  browser,
  page,
  DEFAULT_VIEWPORT,
  weiboWorkerSource,
  readWeiboWorkerRegex,
  watchRuntimeErrors,
  serveBuiltAsset,
  getUnreadMarkReadRequests: () => unreadMarkReadRequests,
  getAutoDreamReportRequests: () => autoDreamReportRequests,
  weiboRelinkHttp,
  communityTutorialHttp,
  pinPageScroll,
  check,
  getScreenshotPage: () => screenshotPage,
  setScreenshotPage: (next) => {
    screenshotPage = next;
  },
  primaryComposer,
  plusButton,
  attachLabel,
  replayRoot,
  replayMarkers,
  EXPECTED_TIMELINE_ROLES,
  waitForReplay,
};

await runComposerAndTimelineSuite(suiteCtx);
await runCardsAndReplayCoreSuite(suiteCtx);
await runPreviewAndMobileScrollSuite(suiteCtx);
await runConnectorsPaymentsAndRecoverySuite(suiteCtx);
await runDensitySettingsAndLifecycleSuite(suiteCtx);

const missingCases = expectedCaseIds.filter((id) => !executedCaseIds.has(id));
if (missingCases.length > 0) {
  failed += 1;
  console.error(
    `not ok - 用例清单门:cases.json 声明的用例未执行 → ${missingCases.join(", ")}\n  (删用例必须同步改 packages/web-react/browser-tests/cases.json)`,
  );
}

// 用例区间之外(harness 启动、用例间隙)出现的运行时错误同样 fail,不许漏网。
const tailErrors = runtimeErrors.slice(reportedErrorCount);
if (tailErrors.length > 0) {
  failed += 1;
  console.error(`not ok - 用例区间之外出现运行时错误:\n  ${formatRuntimeErrors(tailErrors)}`);
}

await browser.close();
console.log(
  failed === 0
    ? `browser-tests: ${caseIndex} 全过(清单 ${expectedCaseIds.length} 条全部执行)`
    : `browser-tests: ${failed} 个失败`,
);
process.exit(failed === 0 ? 0 : 1);

