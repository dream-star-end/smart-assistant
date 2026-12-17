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
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { assertCodexDensityTheme, assertMobileNavSectionsCollapsed, waitForAnimationsSettled } from "./densityHelpers.mjs";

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
  if ((url.pathname.startsWith("/assets/") || url.pathname.startsWith("/icons/")) && ASSET_MIME[ext]) {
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

await check("T34 全面优化模式隐藏不会再更新的旧版梦境失败回执", async () => {
  const memoryRoot = page.locator("#memory-report-root");
  await memoryRoot.getByText("还没有长期记忆", { exact: true }).waitFor({
    state: "visible",
    timeout: 8000,
  });
  const pill = memoryRoot.getByTestId("memory-automation-pill");
  await pill.waitFor({ state: "visible", timeout: 3000 });
  const modal = page.getByTestId("memory-automation-modal");
  try {
    await pill.click();
    await modal.waitFor({ state: "visible", timeout: 5000 });
    await modal.getByText("记忆回收站为空", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    for (let i = 0; i < 40 && autoDreamReportRequests === 0; i += 1) {
      await page.waitForTimeout(50);
    }
    if (autoDreamReportRequests < 1) {
      throw new Error("打开自动学习弹窗后未请求 /api/agents/main/auto-dream-report");
    }
    // 给 React 一个微任务+渲染周期消化 auto-dream-report 响应，再断言失败回执被彻底隐藏。
    await page.waitForTimeout(100);
    if (await modal.getByRole("region", { name: "最近自动学习回执" }).count() !== 0 ||
        await modal.getByRole("region", { name: "Auto-Dream 梦境报告" }).count() !== 0 ||
        await modal.getByText("最近一次自动学习回执", { exact: true }).count() !== 0) {
      throw new Error("全面优化模式仍展示旧版梦境/自动学习报告卡");
    }
    if (await modal.getByText(/本次整理未完成/).count() !== 0 ||
        await memoryRoot.getByText(/本次整理未完成/).count() !== 0) {
      throw new Error("全面优化模式仍展示永远不会更新的旧版失败回执");
    }
  } finally {
    if (await modal.isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      await modal.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
    }
  }
});

await check("T1 点工具条回形针「添加附件」→ filechooser 真实弹出", async () => {
  await attachLabel.waitFor({ state: "visible", timeout: 3000 });
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 3000 }),
    attachLabel.click(),
  ]);
  const probe = join(outDir, "attach-probe.txt");
  writeFileSync(probe, "browser-tests attach probe\n");
  await chooser.setFiles(probe);
});

await check("T2 「+」菜单不再含「添加附件」且不常驻挡住输入区", async () => {
  await attachLabel.waitFor({ state: "visible", timeout: 3000 });
  await plusButton.click();
  const menuAttach = page.getByRole("menuitem", { name: "添加附件" });
  if (await menuAttach.count() !== 0) {
    throw new Error("「+」菜单仍残留「添加附件」项");
  }
  const goalItem = page.getByRole("menuitem", { name: "会话目标" });
  await goalItem.waitFor({ state: "visible", timeout: 3000 });
  await page.keyboard.press("Escape");
  await goalItem.waitFor({ state: "hidden", timeout: 3000 });
});

await check("T3 选文件后 chip 出现且非 error 态(stub 上传 → done)", async () => {
  await page.getByRole("button", { name: "移除 attach-probe.txt" }).waitFor({ state: "visible", timeout: 3000 });
  const retry = await page.getByRole("button", { name: "继续上传 attach-probe.txt" }).count();
  if (retry !== 0) throw new Error("chip 进入了 error 态(出现重试按钮),stub 上传本应 done");
  const uploads = await page.evaluate(() => window.__uploads);
  if (!uploads.includes("attach-probe.txt")) throw new Error(`onUpload 未收到文件: ${JSON.stringify(uploads)}`);
});

await check("T4 file input 结构红线:type=file/无 accept/非 display:none/tabindex=-1", async () => {
  const info = await page.evaluate(() => {
    const labels = Array.from(document.querySelectorAll("label[for]"));
    for (const label of labels) {
      const input = document.getElementById(label.htmlFor);
      if (input instanceof HTMLInputElement && input.type === "file") {
        return {
          hasAccept: input.hasAttribute("accept"),
          display: getComputedStyle(input).display,
          tabIndex: input.tabIndex,
        };
      }
    }
    // 菜单闭合时 label 不在 DOM;input 常驻,退化为直接找 input。
    const input = document.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) return null;
    return {
      hasAccept: input.hasAttribute("accept"),
      display: getComputedStyle(input).display,
      tabIndex: input.tabIndex,
    };
  });
  if (!info) throw new Error("找不到 file input");
  if (info.hasAccept) throw new Error("file input 挂了 accept 白名单(会灰掉国产内核选择器)");
  if (info.display === "none") throw new Error("file input 是 display:none(国产内核会吞掉激活)");
  if (info.tabIndex !== -1) throw new Error(`file input tabindex=${info.tabIndex},应为 -1`);
});

await check("T27 输入框粘贴 PNG 直接上传为图片附件", async () => {
  const textarea = primaryComposer.getByPlaceholder("给从简发消息…");
  await textarea.fill("保留这段正文");
  const pasteResult = await textarea.evaluate((element) => {
    const png = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
      (char) => char.charCodeAt(0),
    );
    const transfer = new DataTransfer();
    transfer.items.add(new File([png], "paste-probe.png", { type: "image/png" }));
    transfer.setData("text/plain", "不应进入正文");
    transfer.setData("text/html", "<b>不应进入正文</b>");
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: transfer,
    });
    const dispatched = element.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented, dispatched };
  });
  if (!pasteResult.defaultPrevented || pasteResult.dispatched) {
    throw new Error(`图片 paste 未阻止默认行为:${JSON.stringify(pasteResult)}`);
  }
  await page.getByRole("button", { name: "移除 paste-probe.png" }).waitFor({ state: "visible", timeout: 3000 });
  const retry = await page.getByRole("button", { name: "继续上传 paste-probe.png" }).count();
  if (retry !== 0) throw new Error("粘贴图片 chip 进入了 error 态");
  const state = await page.evaluate(() => ({
    value: document.querySelector("textarea")?.value,
    uploads: window.__uploads.filter((name) => name === "paste-probe.png"),
  }));
  if (state.value !== "保留这段正文") throw new Error(`粘贴图片污染正文:${JSON.stringify(state.value)}`);
  if (state.uploads.length !== 1) {
    throw new Error(`粘贴图片上传次数=${state.uploads.length},应为 1:${JSON.stringify(state.uploads)}`);
  }
});

await check("T5 惰性 user sidecar 水合后继续保留精确目标与附件", async () => {
  const root = page.locator("#timeline-user-root");
  await root.getByText("EXACT_DEFERRED_USER_MARKER").waitFor({ state: "visible", timeout: 3000 });
  await root.getByRole("button", { name: "继续", exact: true }).click();
  const state = await page.evaluate(() => window.__lazyTimeline);
  if (state.userFetches !== 1) throw new Error(`user payload fetch 次数=${state.userFetches},应为 1`);
  const { continuationText, ...original } = state.userContinuation ?? {};
  const expected = JSON.stringify({
    id: "deferred-user-probe",
    text: "EXACT_DEFERRED_USER_MARKER",
    modelText: "EXACT_MODEL_VISIBLE_PROMPT",
    retryFilename: "exact-retry.txt",
  });
  if (JSON.stringify(original) !== expected) {
    throw new Error(`继续未保留精确 user payload:${JSON.stringify(state.userContinuation)}`);
  }
  if (continuationText === "EXACT_MODEL_VISIBLE_PROMPT" ||
      !continuationText?.includes("EXACT_MODEL_VISIBLE_PROMPT") ||
      !continuationText?.includes("不要重新执行已经完成的步骤")) {
    throw new Error(`继续误重放原请求或丢失精确目标:${JSON.stringify(state.userContinuation)}`);
  }
});

await check("T6 惰性 Agent tape record 水合为真实 ToolCard", async () => {
  const root = page.locator("#timeline-agent-root");
  await root.getByText("终端").waitFor({ state: "visible", timeout: 3000 });
  await root.locator("button").first().click();
  await root.getByText("EXACT_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
  const state = await page.evaluate(() => window.__lazyTimeline);
  if (state.tapeFetches !== 1) throw new Error(`tape payload fetch 次数=${state.tapeFetches},应为 1`);
  const expected = JSON.stringify({
    tapeId: "tape-browser-probe",
    ordinal: 7,
    recordId: "deferred-tool-probe",
    role: "tool",
  });
  if (JSON.stringify(state.tapeFetch) !== expected) {
    throw new Error(`tape payload 定位键漂移:${JSON.stringify(state.tapeFetch)}`);
  }
});

await check("T7 点「+」→「会话目标」→ 激活目标草稿标签且可取消", async () => {
  await plusButton.click();
  const goalItem = page.getByRole("menuitem", { name: "会话目标" });
  await goalItem.waitFor({ state: "visible", timeout: 3000 });
  await goalItem.click();
  const chip = primaryComposer.getByTestId("composer-goal-draft-chip");
  await chip.waitFor({ state: "visible", timeout: 3000 });
  await primaryComposer.getByTestId("composer-goal-draft-dismiss").click();
  await chip.waitFor({ state: "hidden", timeout: 3000 });
});

async function scrollTimelineDiagnostic(stage) {
  return page.evaluate((currentStage) => {
    const state = window.__scrollTimeline;
    const scroller = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
    const row = state.anchor
      ? Array.from(document.querySelectorAll("#timeline-scroll-root [data-chat-virtual-key]"))
        .find((candidate) => candidate.getAttribute("data-chat-virtual-key") === state.anchor.key)
      : null;
    const wrapper = row?.closest("[data-index]");
    const button = document.querySelector(
      "#timeline-scroll-root [data-testid='history-page-loader'] button",
    );
    return {
      stage: currentStage,
      calls: [...state.calls],
      mergedPages: state.mergedPages,
      messageCount: state.messageCount,
      loading: state.loading,
      anchor: state.anchor,
      rowMissing: row === null,
      currentDataIndex: wrapper?.getAttribute("data-index") ?? null,
      currentTop: row instanceof HTMLElement && scroller instanceof HTMLElement
        ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        : null,
      scrollTop: scroller instanceof HTMLElement ? scroller.scrollTop : null,
      scrollHeight: scroller instanceof HTMLElement ? scroller.scrollHeight : null,
      buttonAriaBusy: button?.getAttribute("aria-busy") ?? null,
      buttonText: button?.textContent ?? null,
    };
  }, stage);
}
await check("T8 上滑零请求，点击只取一页、像素锚定且 remount 不重取", async () => {
  const root = page.locator("#timeline-scroll-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  const overflowAnchor = await root.evaluate((node) => getComputedStyle(node).overflowAnchor);
  if (overflowAnchor !== "none") {
    throw new Error(`history scroller overflow-anchor=${overflowAnchor},应为 none`);
  }
  await page.evaluate(() => {
    const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
    if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
    node.scrollTop = 80;
  });
  await page.waitForTimeout(50);
  const rootBox = await root.boundingBox();
  if (!rootBox) throw new Error("scroll probe has no layout box");
  await root.dispatchEvent("pointerdown", {
    pointerType: "mouse",
    pointerId: 77,
    button: 0,
    buttons: 1,
    clientX: rootBox.x + rootBox.width - 1,
    clientY: rootBox.y + 30,
  });
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointercancel", { pointerType: "mouse", pointerId: 77 }));
    const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
    if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
    node.scrollTop = 0;
  });
  await page.waitForTimeout(180);
  const afterCancel = await page.evaluate(() => window.__scrollTimeline.calls);
  if (afterCancel.length !== 0) {
    throw new Error(`pointercancel 后程序滚动被误判为手势:${JSON.stringify(afterCancel)}`);
  }
  // A complete wheel/inertia burst is navigation only. It must reveal the
  // explicit boundary without admitting any history request.
  await root.evaluate((node) => {
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    node.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
  });
  await page.waitForTimeout(200);
  const afterInertia = await page.evaluate(() => window.__scrollTimeline.calls);
  if (afterInertia.length !== 0) {
    throw new Error(`上滑错误触发了历史请求:${JSON.stringify(afterInertia)}`);
  }
  const loadButton = root.getByRole("button", { name: "查看更早历史记录" });
  await loadButton.waitFor({ state: "visible", timeout: 3000 });
  const restorePageScrollT8 = await pinPageScroll(page);
  await loadButton.click();
  try {
    await page.waitForFunction(() => window.__scrollTimeline.mergedPages === 1, null, { timeout: 3000 });
  } catch (err) {
    const diagnostic = await scrollTimelineDiagnostic("merged-pages");
    throw new Error(`${err.message}; diagnostic=${JSON.stringify(diagnostic)}`);
  }
  try {
    await page.waitForFunction(() => {
      const button = document.querySelector("#timeline-scroll-root [data-testid='history-page-loader'] button");
      return button instanceof HTMLButtonElement && button.getAttribute("aria-busy") === "false";
    }, null, { timeout: 3000 });
  } catch (err) {
    const diagnostic = await scrollTimelineDiagnostic("loader-idle");
    throw new Error(`${err.message}; diagnostic=${JSON.stringify(diagnostic)}`);
  }
  const afterClick = await page.evaluate(() => window.__scrollTimeline.calls);
  if (JSON.stringify(afterClick) !== JSON.stringify(["cursor-200"])) {
    throw new Error(`单次点击未严格加载一页:${JSON.stringify(afterClick)}`);
  }
  await restorePageScrollT8();
  const capturedAnchor = await page.evaluate(() => window.__scrollTimeline.anchor);
  if (!capturedAnchor) throw new Error("生产分页回调未捕获可见锚点");
  const afterAnchor = root.locator(`[data-chat-virtual-key="${capturedAnchor.key}"]`);
  const afterBox = await afterAnchor.boundingBox();
  const afterRootBox = await root.boundingBox();
  if (!afterBox || !afterRootBox) throw new Error("tail anchor disappeared after older page merge");
  const delta = Math.abs((afterBox.y - afterRootBox.y) - capturedAnchor.top);
  if (delta > 2) {
    const diagnostic = await page.evaluate(() => ({
      captured: window.__scrollTimeline.anchor,
      scrollTop: document.querySelector("#timeline-scroll-root .timeline-scroll-probe")?.scrollTop,
      scrollHeight: document.querySelector("#timeline-scroll-root .timeline-scroll-probe")?.scrollHeight,
    }));
    throw new Error(`插页后可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ capturedAnchor, afterRelativeTop: afterBox.y - afterRootBox.y, diagnostic })}`);
  }

  // Force the first latest record out of Virtuoso overscan and back using
  // programmatic scroll only. A remount must never refetch a resident page.
  await page.evaluate(() => {
    const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
    if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
    node.scrollTop = node.scrollHeight;
  });
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
    if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
    node.scrollTop = 0;
  });
  await page.waitForTimeout(300);
  const state = await page.evaluate(() => window.__scrollTimeline);
  if (JSON.stringify(state.calls) !== JSON.stringify(["cursor-200"])) {
    throw new Error(`虚拟 remount 重复请求了 cursor:${JSON.stringify(state.calls)}`);
  }
  if (state.messageCount !== 163) {
    throw new Error(`首批记录未常驻:messageCount=${state.messageCount},应为163`);
  }
});

await check("T9 再次上滑仍零请求，第二次点击才继续下一 cursor", async () => {
  const root = page.locator("#timeline-scroll-root .timeline-scroll-probe");
  await root.hover();
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(200);
  const afterWheel = await page.evaluate(() => window.__scrollTimeline.calls);
  if (JSON.stringify(afterWheel) !== JSON.stringify(["cursor-200"])) {
    throw new Error(`第二次上滑错误触发请求:${JSON.stringify(afterWheel)}`);
  }
  await root.getByRole("button", { name: "查看更早历史记录" }).click();
  await page.waitForFunction(() => window.__scrollTimeline.mergedPages === 2, null, { timeout: 3000 });
  await page.waitForTimeout(200);
  const state = await page.evaluate(() => window.__scrollTimeline);
  if (JSON.stringify(state.calls) !== JSON.stringify(["cursor-200", "cursor-100"])) {
    throw new Error(`cursor 顺序/次数错误:${JSON.stringify(state.calls)}`);
  }
  if (state.messageCount !== 227) {
    throw new Error(`第二批合并后真实记录有丢失/替换:messageCount=${state.messageCount},应为227`);
  }
});

await check("T10 归档前插跨出虚拟挂载区仍保持原消息像素位置", async () => {
  const root = page.locator("#timeline-archive-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  await root.evaluate((node) => { node.scrollTop = 0; });
  await page.waitForTimeout(200);
  if ((await page.evaluate(() => window.__archiveTimeline.calls)) !== 0) {
    throw new Error("归档会话滚到顶部时错误自动请求");
  }
  const button = root.getByTestId("history-page-loader").getByRole("button");
  const restorePageScrollT10 = await pinPageScroll(page);
  await button.click();
  await page.waitForFunction(() => window.__archiveTimeline.mergedPages === 1, null, { timeout: 3000 });
  await page.waitForFunction(() => {
    const button = document.querySelector("#timeline-archive-root [data-testid='history-page-loader'] button");
    return button instanceof HTMLButtonElement && button.getAttribute("aria-busy") === "false";
  }, null, { timeout: 3000 });
  await restorePageScrollT10();
  const capturedAnchor = await page.evaluate(() => window.__archiveTimeline.anchor);
  if (!capturedAnchor) throw new Error("归档分页回调未捕获可见锚点");
  await page.waitForFunction(({ key, top }) => {
    const root = document.querySelector("#timeline-archive-root .timeline-scroll-probe");
    const anchor = document.querySelector(`#timeline-archive-root [data-chat-virtual-key="${key}"]`);
    if (!(root instanceof HTMLElement) || !(anchor instanceof HTMLElement)) return false;
    return Math.abs(
      (anchor.getBoundingClientRect().top - root.getBoundingClientRect().top) - top,
    ) <= 2;
  }, capturedAnchor, { timeout: 3000 });
  const afterAnchor = root.locator(`[data-chat-virtual-key="${capturedAnchor.key}"]`);
  const afterBox = await afterAnchor.boundingBox();
  const afterRootBox = await root.boundingBox();
  if (!afterBox || !afterRootBox) throw new Error("归档前插 80 行后原锚点被虚拟列表丢失");
  const delta = Math.abs((afterBox.y - afterRootBox.y) - capturedAnchor.top);
  if (delta > 2) {
    const diagnostic = await page.evaluate(() => ({
      scrollTop: document.querySelector("#timeline-archive-root .timeline-scroll-probe")?.scrollTop,
      scrollHeight: document.querySelector("#timeline-archive-root .timeline-scroll-probe")?.scrollHeight,
    }));
    throw new Error(`归档前插后可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ capturedAnchor, afterRelativeTop: afterBox.y - afterRootBox.y, diagnostic })}`);
  }
  const state = await page.evaluate(() => window.__archiveTimeline);
  if (state.calls !== 1 || state.messageCount !== 200) {
    throw new Error(`归档单击加载契约错误:${JSON.stringify(state)}`);
  }
});

async function expandPaintAnchorWindow() {
  const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
  const restore = await pinPageScroll(page);
  try {
    for (let step = 0; step < 4; step += 1) {
      const count = await page.evaluate(() => window.__paintAnchor.snapshot().windowCount);
      if (count >= 160) return count;
      const clicked = await page.evaluate(() => {
        const button = document.querySelector(
          "#timeline-paint-anchor-root [data-testid='history-page-loader'] button",
        );
        if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
        button.click();
        return true;
      });
      if (!clicked) {
        throw new Error(`画窗扩窗第 ${step} 步没有可点加载按钮, windowCount=${count}`);
      }
      try {
        await page.waitForFunction(
          (prev) => window.__paintAnchor.snapshot().windowCount > prev,
          count,
          { timeout: 2000 },
        );
      } catch (err) {
        const now = await page.evaluate(() => window.__paintAnchor.snapshot());
        throw new Error(`画窗扩窗第 ${step} 步 windowCount 未增加: ${count} → ${JSON.stringify(now)}; ${err.message}`);
      }
    }
  } finally {
    await restore();
  }
  return page.evaluate(() => window.__paintAnchor.snapshot().windowCount);
}

// armSticky 会 bumpPaint 触发一次 React 渲染;若紧接着在同一任务里写 scrollTop,该渲染会先于
// scroll 事件提交,MessageList 只能拿到贴底时捕获的旧锚点做校正(真 App 里 following 只在
// scroll 事件内翻转,不存在这种顺序)。等两帧让 arm 的渲染落地,再做用户滚动。
async function settlePaintFrames() {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
  }));
}

await check("T52 follow→unfollow 画窗从尾窗切换时锚点不跳", async () => {
  await page.evaluate(() => window.__mountPaintProbes());
  const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  await expandPaintAnchorWindow();
  await page.evaluate(() => window.__paintAnchor.armSticky());
  try {
    await page.waitForFunction(() => {
      const snap = window.__paintAnchor.snapshot();
      // 画窗启用契约(timelinePaint.ts):PAINT_MIN_ITEMS=12、overscan 1.5 视口;400px 视口下
      // 稳定画窗 = 12 行(旧夹具 >=50 对应已废弃的 PAINT_MIN_ITEMS=36 常量)。
      return snap.following && snap.windowCount >= 160 && snap.paintCount >= 12 && snap.paintCount < snap.windowCount;
    }, null, { timeout: 3000 });
  } catch (err) {
    const snap = await page.evaluate(() => window.__paintAnchor.snapshot());
    throw new Error(`贴底后画窗未启用: ${err.message}; snap=${JSON.stringify(snap)}`);
  }
  await settlePaintFrames();
  // 尾窗 = PAINT_MIN_ITEMS(12)行 + 1.5 视口 overscan;-80px 已不足以让画窗离开尾窗
  // (旧 PAINT_MIN_ITEMS=36 时代的写法)。改为把视口顶落到尾窗首行上方 200px:视口上部是
  // 估高 spacer、首行可见于 y≈200,旧尾窗不再覆盖视口 → 画窗必须切到滚动窗;首行就是
  // "上滑前可见的那条消息",其像素位置在 spacer 估高变真实高度时不得跳动。
  const before = await page.evaluate(() => {
    const scroller = document.querySelector("#timeline-paint-anchor-root .timeline-scroll-probe");
    const first = scroller?.querySelector("[data-chat-virtual-key]");
    if (!(scroller instanceof HTMLElement) || !(first instanceof HTMLElement)) {
      throw new Error("missing paint scroller / first painted row");
    }
    const firstOffset =
      first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    window.__paintAnchor.userScrollBy(Math.max(0, firstOffset - 200) - scroller.scrollTop);
    return window.__paintAnchor.snapshot();
  });
  if (!before.key || before.top == null) {
    throw new Error(`unfollow 前未捕获可见锚点:${JSON.stringify(before)}`);
  }
  if (before.top < 0 || before.top > before.clientHeight) {
    throw new Error(`unfollow 前锚点不在视口内:${JSON.stringify(before)}`);
  }
  try {
    await page.waitForFunction((prev) => {
      const now = window.__paintAnchor.snapshot();
      return !now.following && (now.spacerTop !== prev.spacerTop || now.paintCount !== prev.paintCount);
    }, before, { timeout: 3000 });
  } catch (err) {
    const now = await page.evaluate(() => window.__paintAnchor.snapshot());
    throw new Error(`画窗未从尾窗切走: ${err.message}; before=${JSON.stringify(before)}; now=${JSON.stringify(now)}`);
  }
  const afterTop = await page.evaluate((key) => window.__paintAnchor.rowTop(key), before.key);
  const after = await page.evaluate(() => window.__paintAnchor.snapshot());
  if (after.following) {
    throw new Error(`画窗切换后仍处于贴底:${JSON.stringify(after)}`);
  }
  if (afterTop == null) {
    throw new Error(`画窗切换后锚点行丢失:${JSON.stringify({ before, after })}`);
  }
  const delta = Math.abs(afterTop - before.top);
  if (delta > 2) {
    throw new Error(`follow→unfollow 画窗切换锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ before, after, afterTop })}`);
  }
});

await check("T53 继续上滑画窗滑动时锚点不跳", async () => {
  await page.evaluate(() => window.__mountPaintProbes());
  const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  await expandPaintAnchorWindow();
  await page.evaluate(() => window.__paintAnchor.armSticky());
  await page.waitForFunction(() => window.__paintAnchor.snapshot().following === true, null, { timeout: 3000 });
  await settlePaintFrames();
  await page.evaluate(() => {
    const node = document.querySelector("#timeline-paint-anchor-root .timeline-scroll-probe");
    if (!(node instanceof HTMLElement)) throw new Error("missing paint scroller");
    window.__paintAnchor.userScrollBy(-(Math.max(0, node.scrollTop - 12000)));
  });
  await page.waitForFunction(() => window.__paintAnchor.snapshot().following === false, null, { timeout: 3000 });
  await settlePaintFrames();
  let sawPaintSlide = false;
  // 每步 500px < 1.5 视口 overscan(600px):滚动后视口仍与已挂载行相邻,snapshot 捕到的
  // 首个挂载行在画窗滑动后必须仍挂载且不动(旧 2500px 步长对应已废弃的 36 行最小画窗,
  // 在 12 行画窗下会整段越过已挂载区,锚点必卸,不是产品契约)。6 步共 3000px ≈ 12 行,
  // 足以越过 PAINT_HYSTERESIS_ITEMS=3 触发至少一次画窗滑动。
  for (let step = 0; step < 6; step += 1) {
    const before = await page.evaluate(() => {
      window.__paintAnchor.userScrollBy(-500);
      return window.__paintAnchor.snapshot();
    });
    if (!before.key || before.top == null) {
      throw new Error(`上滑第 ${step} 步未捕获锚点:${JSON.stringify(before)}`);
    }
    await page.waitForTimeout(80);
    const after = await page.evaluate((key) => ({
      snap: window.__paintAnchor.snapshot(),
      top: window.__paintAnchor.rowTop(key),
    }), before.key);
    if (after.snap.following) {
      throw new Error(`继续上滑后错误恢复贴底:${JSON.stringify({ step, before, after })}`);
    }
    const paintSlid = after.snap.spacerTop !== before.spacerTop || after.snap.paintCount !== before.paintCount;
    if (paintSlid) sawPaintSlide = true;
    if (after.top == null) {
      if (paintSlid) {
        throw new Error(`画窗滑动后可见锚点被卸:${JSON.stringify({ step, before, after })}`);
      }
      continue;
    }
    const delta = Math.abs(after.top - before.top);
    if (delta > 2) {
      throw new Error(`画窗滑动锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ step, before, after })}`);
    }
  }
  if (!sawPaintSlide) {
    throw new Error("继续上滑未观察到画窗滑动，无法证明 spacer 切换不跳");
  }
});

await check("T54 短会话滚入时 200px 估高变真实高度不把内容推底", async () => {
  await page.evaluate(() => window.__mountPaintProbes());
  const root = page.locator("#timeline-estimate-anchor-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  const before = await page.evaluate(() => {
    window.__estimateAnchor.armSticky();
    window.__estimateAnchor.userScrollBy(-120);
    return window.__estimateAnchor.snapshot();
  });
  const grown = await page.evaluate(() => window.__estimateAnchor.growAboveViewport(220));
  if (!grown) {
    throw new Error(`短会话未找到视口上方行可增高:${JSON.stringify(before)}`);
  }
  if (!before.key || before.top == null) {
    throw new Error(`短会话未捕获可见锚点:${JSON.stringify(before)}`);
  }
  await page.waitForTimeout(80);
  const afterTop = await page.evaluate((key) => window.__estimateAnchor.rowTop(key), before.key);
  const after = await page.evaluate(() => window.__estimateAnchor.snapshot());
  if (after.following) {
    throw new Error(`短会话估高结算后错误恢复贴底:${JSON.stringify(after)}`);
  }
  if (afterTop == null) {
    throw new Error(`短会话估高结算后锚点丢失:${JSON.stringify({ before, after })}`);
  }
  const delta = Math.abs(afterTop - before.top);
  if (delta > 2) {
    throw new Error(`短会话估高变真实高度锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ before, after, afterTop })}`);
  }
  const dist = after.scrollHeight - after.scrollTop - after.clientHeight;
  if (dist < 8) {
    throw new Error(`短会话估高结算把内容推到底部: dist=${dist}; ${JSON.stringify({ before, after })}`);
  }
});

await check("T60 离底后新追加的 user 行立刻进入画窗而非落入底 spacer", async () => {
  await page.evaluate(() => window.__mountPaintProbes());
  const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
  await root.waitFor({ state: "visible", timeout: 3000 });
  await expandPaintAnchorWindow();
  await page.evaluate(() => window.__paintAnchor.armSticky());
  try {
    await page.waitForFunction(() => {
      const snap = window.__paintAnchor.snapshot();
      return snap.following && snap.windowCount >= 160 && snap.paintCount >= 12 && snap.paintCount < snap.windowCount;
    }, null, { timeout: 3000 });
  } catch (err) {
    const snap = await page.evaluate(() => window.__paintAnchor.snapshot());
    throw new Error(`贴底后画窗未启用: ${err.message}; snap=${JSON.stringify(snap)}`);
  }
  await settlePaintFrames();
  // 离底后追加一条乐观 user 行(与 App 发送同形:local/sending),不滚动、不 follow。
  // 断言:该行立刻挂载并渲染正文、底 spacer 为 0(end 吸收到尾部)、画窗不缩、
  // 不误恢复贴底、原可见锚点像素不跳。
  const appendAndAssert = async (label, stable) => {
    const appendedKey = await page.evaluate(() => window.__paintAnchor.appendUserRow("PAINT_TAIL_APPEND_ROW"));
    if (!appendedKey) throw new Error(`${label}: appendUserRow 未返回 virtual key`);
    try {
      await page.waitForFunction((key) => {
        const row = document.querySelector(`#timeline-paint-anchor-root [data-chat-virtual-key="${key}"]`);
        return row instanceof HTMLElement;
      }, appendedKey, { timeout: 3000 });
    } catch (err) {
      const now = await page.evaluate(() => window.__paintAnchor.snapshot());
      throw new Error(`${label}: 离底后新追加的 user 行落在底 spacer 未渲染: ${err.message}; before=${JSON.stringify(stable)}; now=${JSON.stringify(now)}`);
    }
    await settlePaintFrames();
    const after = await page.evaluate(() => window.__paintAnchor.snapshot());
    if (after.following) throw new Error(`${label}: 追加后错误恢复贴底:${JSON.stringify(after)}`);
    if (after.windowCount !== stable.windowCount + 1) {
      throw new Error(`${label}: 追加后 windowCount 应 +1: ${stable.windowCount} → ${after.windowCount}`);
    }
    const bottomSpacer = await page.evaluate(() => {
      const spacer = document.querySelector("#timeline-paint-anchor-root [data-testid='timeline-paint-spacer-bottom']");
      return spacer instanceof HTMLElement ? spacer.getBoundingClientRect().height : 0;
    });
    if (bottomSpacer > 0) {
      throw new Error(`${label}: 追加后底 spacer 仍有 ${bottomSpacer}px:新行未被画窗 end 吸收; ${JSON.stringify({ stable, after })}`);
    }
    if (after.paintCount < stable.paintCount) {
      throw new Error(`${label}: 追加后画窗收缩: paintCount ${stable.paintCount} → ${after.paintCount}`);
    }
    const anchorTop = await page.evaluate((key) => window.__paintAnchor.rowTop(key), stable.key);
    if (anchorTop == null) throw new Error(`${label}: 追加后原可见锚点行丢失:${JSON.stringify({ stable, after })}`);
    const delta = Math.abs(anchorTop - stable.top);
    if (delta > 2) {
      throw new Error(`${label}: 追加吸收 end 时可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ stable, after, anchorTop })}`);
    }
    const text = await page.evaluate((key) => {
      const row = document.querySelector(`#timeline-paint-anchor-root [data-chat-virtual-key="${key}"]`);
      return row ? row.textContent : null;
    }, appendedKey);
    if (!text || !text.includes("PAINT_TAIL_APPEND_ROW")) {
      throw new Error(`${label}: 追加行已挂载但正文未渲染: ${JSON.stringify(text)}`);
    }
    return after;
  };
  const unfollowBy = async (delta) => {
    const moved = await page.evaluate((d) => {
      window.__paintAnchor.userScrollBy(d);
      return window.__paintAnchor.snapshot();
    }, delta);
    if (!moved.key || moved.top == null) throw new Error(`离底 ${delta}px 后未捕获可见锚点:${JSON.stringify(moved)}`);
    await page.waitForFunction(() => window.__paintAnchor.snapshot().following === false, null, { timeout: 3000 });
    await settlePaintFrames();
    const stable = await page.evaluate(() => window.__paintAnchor.snapshot());
    if (stable.following) throw new Error(`离底 ${delta}px 后仍贴底:${JSON.stringify(stable)}`);
    if (stable.paintCount !== moved.paintCount || stable.spacerTop !== moved.spacerTop) {
      throw new Error(`离底 ${delta}px 不应让画窗滑动(前提失效):${JSON.stringify({ moved, stable })}`);
    }
    return stable;
  };
  // (A) 距底 80px:模型内旧尾窗未覆盖视口 → 画窗随追加整体后移一位(start+1)。修复前
  //     ResizeObserver effect 在 messages.length 变化时用已位移的 DOM 重捕锚点,span 校正
  //     误判「未动」被跳过,视口内容上跳一行间距(16px)。
  await appendAndAssert("A(-80)", await unfollowBy(-80));
  // (B) 再上移 420px(距底约 500px):旧尾窗仍覆盖视口、end 只 +1(< PAINT_HYSTERESIS_ITEMS)。
  //     修复前 selectPaintRange 的 hysteresis 保住旧 end,新行只落到底 spacer,滚动前不渲染。
  await appendAndAssert("B(-500)", await unfollowBy(-420));
});

await check("T61 刷新后 HUD 仍钉住且畸形 agent-group 只落 MessageBoundary 邻居仍在", async () => {
  await page.evaluate(() => window.__mountHudProbe());
  const probe = page.locator("#hud-refresh-root [data-testid='hud-refresh-probe']");
  await probe.waitFor({ state: "visible", timeout: 3000 });
  // (a) sending=false(刷新形态)下当前轮有未完成任务 → HUD 钉住并显示进度与待办。
  const tracker = probe.locator("[data-testid='hud-refresh-tracker']");
  await tracker.getByText("任务列表 1/2", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  await tracker.getByText("容器重建后真机验证", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  // (b) 邻居行仍在:用户「继续」与终稿「已处理完毕。」
  await probe.getByText("继续", { exact: true }).first().waitFor({ state: "visible", timeout: 3000 });
  await probe.getByText("已处理完毕。", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  // (c) 整棵时间线未被畸形行打穿。
  if ((await probe.getByText("会话内容渲染失败", { exact: true }).count()) !== 0) {
    throw new Error("畸形 agent-group 打穿 SessionTimelineBoundary:整棵时间线渲染失败");
  }
  if ((await probe.locator("[data-testid='timeline-fatal-error']").count()) !== 0) {
    throw new Error("畸形 agent-group 触发 timeline-fatal-error");
  }
  // (d) 同轮两条 agent-group(含畸形 ag-bad-steps)并入一张团队面板行(key=ag-coding);
  //     该行必须仍在列表里且列表未坍塌:畸形成员只能落 per-message MessageBoundary,不吞整行。
  const teamRow = probe.locator("[data-chat-virtual-key='ag-coding']");
  if ((await teamRow.count()) !== 1) {
    throw new Error(`含畸形成员的团队面板行未渲染: count=${await teamRow.count()}`);
  }
  const rowCount = await probe.locator("[data-chat-virtual-key]").count();
  if (rowCount < 4) {
    throw new Error(`时间线行数异常(应含 user/tool/team/assistant): ${rowCount}`);
  }
});

await check("T11 direct-timeline 思考完成后自动折叠且可完整展开", async () => {
  const root = page.locator("#timeline-thinking-root");
  const body = root.getByText("EXACT_LIVE_TIMELINE_THINKING");
  await body.waitFor({ state: "visible", timeout: 3000 });
  await root.getByRole("button", { name: "思考过程" }).waitFor({ state: "visible", timeout: 3000 });

  await page.evaluate(() => window.__completeTimelineThinking());

  await body.waitFor({ state: "hidden", timeout: 3000 });
  const completed = root.getByRole("button", { name: /已思考/ });
  await completed.waitFor({ state: "visible", timeout: 3000 });
  await completed.click();
  await body.waitFor({ state: "visible", timeout: 3000 });
});

// 卡片可见按钮的**正向**结构不变量。
// 过去这里是 `getByRole('button', { name: '查看原始完整记录' }).count() === 0` 的缺席断言:
// 那条文案早已从产品里删干净(2026-07-26 核实 packages/web-react/src 只剩测试文件提到它),
// 断言恒真;文案一改名就更是四条同时静默失效。改成"卡内可见按钮名单恰好等于白名单":
// 冗余入口回归 → 名单多出一项 → 红;入口改名重现 → 同样多出一项 → 红。
async function visibleButtonNames(scopeSelector) {
  return page.evaluate((selector) => {
    const scope = document.querySelector(selector);
    if (!scope) throw new Error(`缺少挂载根 ${selector}`);
    // 可及名按 accname 优先级取:aria-labelledby(工具卡表头,tools 审计 T-22 起) > aria-label > 文本。
    const nameOf = (node) => {
      const labelledBy = node.getAttribute("aria-labelledby");
      if (labelledBy) {
        return labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? "")
          .join(" ");
      }
      return node.getAttribute("aria-label") ?? node.textContent ?? "";
    };
    return Array.from(scope.querySelectorAll("button"))
      .filter((node) => node.getClientRects().length > 0)
      .map((node) => nameOf(node).replace(/\s+/g, " ").trim());
  }, scopeSelector);
}
async function assertVisibleButtonSet(scopeSelector, expected, label) {
  const actual = await visibleButtonNames(scopeSelector);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} 可见按钮名单漂移:实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`);
  }
}

await check("T12 Agent 卡按钮名单恰好为白名单(无冗余原始记录入口)且真实过程可见", async () => {
  const single = page.locator("#single-agent-card-root");
  await single.getByText("SINGLE_AGENT_CARD").click();
  await single.getByText("SINGLE_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
  await assertVisibleButtonSet("#single-agent-card-root", ["SINGLE_AGENT_CARD完成"], "单 Agent 卡");

  const team = page.locator("#team-agent-card-root");
  await team.getByText("团队协作 · 1 个专家").click();
  await team.getByText("TEAM_AGENT_CARD").click();
  await team.getByText("TEAM_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
  await assertVisibleButtonSet(
    "#team-agent-card-root",
    ["团队协作 · 1 个专家✓ 1 完成", "TEAM_AGENT_CARDTEAM_AGENT_GOAL完成"],
    "团队队员卡",
  );

  // 表头可及名 = 标签 + 摘要 + 状态(T-22 起不再是「收起终端详情」);展开态由 aria-expanded 表达。
  await assertVisibleButtonSet("#timeline-agent-root", ["终端 printf exact 完成"], "通用 ToolCard");
});

await check("T13 工具卡触控尺寸、键盘交互、渐进列表与移动宽度", async () => {
  const root = page.locator("#tool-card-polish-root");
  const header = root.getByRole("button", { name: /^搜索 AI 市场/ });
  await header.waitFor({ state: "visible", timeout: 3000 });
  if ((await header.getAttribute("aria-expanded")) !== "false") throw new Error("完成态工具卡应默认折叠");
  const box = await header.boundingBox();
  if (!box || box.height < TOUCH_MIN) throw new Error(`工具卡头部高度=${box?.height ?? 0}px，应至少 44px`);

  // exact:true 是必需的:子串匹配下"浏览器能力 1"在展开到 10 条后会同时命中
  // "浏览器能力 10",触发 strict mode violation = 假红。
  await header.focus();
  await header.press("Enter");
  if ((await header.getAttribute("aria-expanded")) !== "true") throw new Error("Enter 后表头 aria-expanded 应为 true");
  await root.getByText("浏览器能力 1", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  if (await root.getByText("浏览器能力 9", { exact: true }).count() !== 0) {
    throw new Error("市场列表未按需渐进展示");
  }
  // 卡内文字型操作(查看更多 / 展开全部 / 收起…)与表头同一 44px 触控标准(tools 审计 T-08)。
  // Chromium keeps hover:none even after CDP touch emulation is disabled.
  // Never mutate the shared desktop page's media: measure the same real card
  // in an isolated touch context, then prove the desktop contract is intact.
  const more = root.getByRole("button", { name: /查看更多/ });
  await more.waitFor({ state: "visible", timeout: 3000 });
  const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const touchPage = await touchContext.newPage();
    watchRuntimeErrors(touchPage, "T13-isolated-touch");
    await touchPage.route("**/*", serveBuiltAsset);
    const touchUrl = "http://127.0.0.1/__openclaude_browser_tool_touch__";
    await touchPage.route(touchUrl, (route) => route.fulfill({ status: 200, contentType: "text/html", body: toolTouchHtml }));
    await touchPage.goto(touchUrl);
    if (!(await touchPage.evaluate(() => matchMedia("(hover:none)").matches))) {
      throw new Error("独立触屏上下文没有启用hover:none");
    }
    const touchRoot = touchPage.locator("#tool-card-polish-root");
    await touchRoot.getByRole("button", { name: /^搜索 AI 市场/ }).click();
    const touchMore = await touchRoot.getByRole("button", { name: /查看更多/ }).boundingBox();
    if (!touchMore || touchMore.height < TOUCH_MIN) {
      throw new Error(`触屏下卡内查看更多高度=${touchMore?.height ?? 0}px，应至少44px`);
    }
  } finally {
    await touchContext.close();
  }
  const desktopMedia = await page.evaluate(() => ({ hover: matchMedia("(hover:hover)").matches, touch: navigator.maxTouchPoints }));
  if (!desktopMedia.hover || desktopMedia.touch !== 0) {
    throw new Error(`T13污染了共享桌面媒体条件: ${JSON.stringify(desktopMedia)}`);
  }
  await more.click();
  await root.getByText("浏览器能力 10", { exact: true }).waitFor({ state: "visible", timeout: 3000 });

  await header.focus();
  await header.press("Space");
  await root.getByText("浏览器能力 1", { exact: true }).waitFor({ state: "hidden", timeout: 3000 });
  const width = await root.evaluate((node) => ({ client: node.clientWidth, scroll: node.scrollWidth }));
  if (width.scroll > width.client) throw new Error(`375px 级工具卡横向溢出:${JSON.stringify(width)}`);
  // 折叠态按钮名单恰好只剩卡头(同 T12:正向名单代替恒真的文案缺席断言)。
  await assertVisibleButtonSet("#tool-card-polish-root", ["搜索 AI 市场 browser 完成"], "美化后的工具卡");
});

await check("T36 被中断历史子任务显示已取消，实时未完成子任务仍运行中", async () => {
  const interrupted = page.locator("#interrupted-historical-tool");
  await interrupted.getByText("已取消", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  if (await interrupted.locator(".animate-spin").count() !== 0) {
    throw new Error("被中断的历史子任务仍显示运行中 spinner");
  }

  const live = page.locator("#live-incomplete-tool");
  await live.getByText("运行中", { exact: true }).waitFor({ state: "attached", timeout: 3000 });
  if (await live.locator(".animate-spin").count() !== 1) {
    throw new Error("实时未完成子任务没有保持运行中 spinner");
  }

  const completed = page.locator("#completed-interrupted-tool");
  await completed.getByText("完成", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  if (await completed.getByText("已取消", { exact: true }).count() !== 0) {
    throw new Error("中断 turn 中已完成的子任务被误标为取消");
  }
});

await check("T14 消息反馈弹窗关闭后把焦点还给原消息动作", async () => {
  const trigger = page.getByRole("button", { name: "打开消息反馈" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "反馈这条回复" });
  await dialog.waitFor({ state: "visible", timeout: 3000 });
  if (!(await page.getByLabel("附上以上回复摘录，帮助定位问题").isChecked())) {
    throw new Error("当前回复摘录未以用户可见勾选态呈现");
  }
  await dialog.getByRole("button", { name: "关闭" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 3000 });
  const handle = await trigger.elementHandle();
  if (!handle) throw new Error("关闭后找不到原消息动作按钮");
  await page.waitForFunction(
    (el) => el instanceof HTMLElement && document.activeElement === el,
    handle,
    { timeout: 3000 },
  );
});

await check("T15 活动 turn 中专用 Ask UI 在移动端可点选并提交", async () => {
  // 移动视口是本用例的局部条件,必须还原:主 harness 页面被后续用例复用,
  // 遗留 390×844 会静默改变别人的布局/像素断言语义。
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await runAskQuestionMobileCase();
  } finally {
    if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
  }
});

async function runAskQuestionMobileCase() {
  await page.evaluate(() => window.__mountAskQuestion());
  const dialog = page.getByRole("dialog", { name: "用户问答" });
  await dialog.waitFor({ state: "visible", timeout: 3000 });
  await dialog.getByRole("radio", { name: /仿古画卷2\.5D/ }).click();
  await dialog.getByRole("button", { name: "提交" }).click();
  await dialog.waitFor({ state: "hidden", timeout: 3000 });
  const responses = await page.evaluate(() => window.__askQuestion.responses);
  if (responses.length !== 1) {
    throw new Error(`Ask UI 回调次数=${responses.length},应为 1`);
  }
  const response = responses[0];
  const expected = {
    requestId: "ask-active-r1",
    behavior: "allow",
    updatedInput: {
      questions: [
        {
          header: "画面风格",
          question: "画面风格选哪种?",
          multiSelect: false,
          options: [
            { label: "仿古画卷2.5D", description: "推荐，接近原画美感" },
            { label: "全3D低多边形", description: "偏现代游戏风格" },
          ],
        },
      ],
      answers: { "画面风格选哪种?": "仿古画卷2.5D" },
    },
  };
  if (JSON.stringify(response) !== JSON.stringify(expected)) {
    throw new Error(`Ask UI 回传漂移:${JSON.stringify(response)}`);
  }
}

await check("T18 点助手“引用”→预览可取消→再次引用后随正文发送", async () => {
  const root = page.locator("#message-quote-root");
  // OCV5-359:「引用」在助手动作条的「更多操作」菜单里(Portal,按页面级 menuitem 定位)。
  const more = root.getByTestId("assistant-actions").getByRole("button", { name: "更多操作" });
  const quote = {
    click: async () => {
      await more.click();
      await page.getByRole("menu").getByRole("menuitem", { name: "引用" }).click();
      await page.getByRole("menu").waitFor({ state: "hidden", timeout: 3000 });
    },
  };
  await quote.click();
  await root.getByText("正在引用 从简").waitFor({ state: "visible", timeout: 3000 });
  await root.getByText("这是需要被引用的完整回答").last().waitFor({ state: "visible", timeout: 3000 });
  await root.getByRole("button", { name: "取消引用" }).click();
  if (await root.getByText("正在引用 从简").count()) {
    throw new Error("取消后引用预览仍存在");
  }
  await quote.click();
  const composer = root.getByPlaceholder("给从简发消息…");
  await composer.fill("请重点解释这一段");
  await root.getByRole("button", { name: "发送" }).click();
  const sends = await page.evaluate(() => window.__messageQuote.sends);
  const expected = [{
    text: "请重点解释这一段",
    replyTo: {
      messageId: "assistant-quote-probe",
      role: "assistant",
      text: "这是需要被引用的完整回答",
    },
  }];
  if (JSON.stringify(sends) !== JSON.stringify(expected)) {
    throw new Error(`引用发送参数不完整:${JSON.stringify(sends)}`);
  }
});

await check("T19 真 IndexedDB 多标签陈旧快照不抹除/复活发送日志", async () => {
  const result = await page.evaluate(() => window.__runPendingDispatchJournalProbe());
  if (!result.survivedStaleWrite) {
    throw new Error("陈旧 whole-session 写入抹除了 exact pending-dispatch journal");
  }
  if (!result.resistedResurrection) {
    throw new Error("已 ACK 删除的 exact pending-dispatch 被陈旧快照复活");
  }
});

// ── T21 真 WS 帧 replay ────────────────────────────────────────────────────────
// 断言的是**用户可见事实**:一轮真实帧进来,时间线上该出现几条、什么顺序、工具卡里
// 是不是那条真命令与真输出、思考卡是不是实时展开而终态自动折叠、终态有没有清掉发送态。
// 中间任何一层(帧解析 / reducer 归并键 / 虚拟条目键 / 卡片分派)漂了都会红。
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

await check("T21 真 WS 帧驱动真时间线:条目顺序、工具卡内容、思考折叠、终态清发送", async () => {
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`真实发送未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  // 乐观 user 行先落地,且 socket 认为该会话正在等响应。
  await waitForReplay(
    (s) => s.rows.length === 1 && s.rows[0].role === "user" && s.sending,
    "真实发送后没有出现唯一一条 user 行 + 发送态",
  );
  await replayRoot.getByText(replayMarkers.userText).waitFor({ state: "visible", timeout: 3000 });

  // ① thinking 帧:实时思考正文可见(live 展开),这是 #158 折叠回归的正向对照。
  await page.evaluate(() => window.__replayDrive.pushNextFrame());
  await replayRoot.getByText(replayMarkers.thinking).waitFor({ state: "visible", timeout: 3000 });

  // ② 其余帧(tool_use → tool_output_tail → tool_result → 正文两段 delta → isFinal)。
  const pushed = await page.evaluate(() => window.__replayDrive.pushRemainingFrames());
  const total = await page.evaluate(() => window.__replayDrive.frameCount());
  if (pushed !== total) throw new Error(`帧未全部推入: ${pushed}/${total}`);

  // 终态:发送态清掉(isFinal 被消化),时间线恰好四条真实记录且顺序正确。
  const settled = await waitForReplay(
    (s) => !s.sending && s.rows.length === 4,
    "终帧到达后没有收敛为 4 条时间线记录 + 非发送态",
  );
  const roles = settled.rows.map((r) => r.role);
  if (JSON.stringify(roles) !== JSON.stringify(EXPECTED_TIMELINE_ROLES)) {
    throw new Error(`时间线条目顺序漂移: ${JSON.stringify(roles)}`);
  }
  // 虚拟列表实际挂载的条目键必须与逻辑行一一对应(条目键漂移=虚拟列表重复/丢行)。
  if (settled.keys.length !== settled.rows.length) {
    throw new Error(
      `虚拟条目数(${settled.keys.length})与逻辑行数(${settled.rows.length})不一致: ${JSON.stringify(settled.keys)}`,
    );
  }

  // 工具卡:头部直出 wire 携带的真命令;展开后是 wire 携带的真输出(不是 stub 替身)。
  await replayRoot.getByText(replayMarkers.toolCommand).first().waitFor({ state: "visible", timeout: 3000 });
  const toolRowKey = settled.rows.find((r) => r.role === "tool")?.id;
  if (!toolRowKey) throw new Error("时间线里没有 tool 行");
  const toolCard = replayRoot
    .locator("[data-chat-virtual-key]")
    .filter({ hasText: replayMarkers.toolCommand })
    .first();
  await toolCard.locator("button").first().click();
  await toolCard.getByText(replayMarkers.toolOutput).waitFor({ state: "visible", timeout: 3000 });

  // assistant 终态正文:两段 delta 必须拼成同一条回答(而不是裂成两行)。
  await replayRoot.getByText(replayMarkers.answerHead).waitFor({ state: "visible", timeout: 3000 });
  await replayRoot.getByText(replayMarkers.answerTail).waitFor({ state: "visible", timeout: 3000 });
  const assistantRows = settled.rows.filter((r) => r.role === "assistant");
  if (assistantRows.length !== 1) {
    throw new Error(`两段 text delta 没有合并成单条 assistant 行: ${assistantRows.length} 条`);
  }

  // 思考卡:终态自动折叠(正文隐藏),受信点击后完整正文恢复。
  const thinkingBody = replayRoot.getByText(replayMarkers.thinking);
  await thinkingBody.waitFor({ state: "hidden", timeout: 3000 });
  const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
  await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
  await thinkingHeader.click();
  await thinkingBody.waitFor({ state: "visible", timeout: 3000 });
});

// ── T22 Enter / Shift+Enter / 中文 IME ────────────────────────────────────────
// jsdom 里合成 KeyboardEvent 不带组合态(isComposing 物理恒 false),所以
// `!e.nativeEvent.isComposing` 这道守卫在单测里等于不存在:删掉它单测照绿,而线上
// 中文用户选词按回车就会误发半截草稿。这里用 CDP Input.imeSetComposition 造真实组合态。
await check("T22 Enter 发送 / Shift+Enter 换行 / IME 组合中回车不误发", async () => {
  const composer = primaryComposer.getByPlaceholder("给从简发消息…");
  await composer.waitFor({ state: "visible", timeout: 3000 });
  const sendCount = async () => (await page.evaluate(() => window.__sends)).length;
  const value = () => composer.inputValue();
  const before = await sendCount();

  // ① Shift+Enter = 换行,绝不发送。
  await composer.click();
  await composer.fill("");
  await page.keyboard.type("第一段");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("第二段");
  if (await sendCount() !== before) throw new Error("Shift+Enter 误发了消息");
  if (await value() !== "第一段\n第二段") {
    throw new Error(`Shift+Enter 没有插入换行: ${JSON.stringify(await value())}`);
  }

  // ② 中文 IME 组合中:回车是"确认候选词",绝不能发送。
  const cdp = await page.context().newCDPSession(page);
  try {
    await composer.fill("");
    await cdp.send("Input.imeSetComposition", {
      text: "zhongwen",
      selectionStart: 8,
      selectionEnd: 8,
    });
    const composingValue = await value();
    if (!composingValue.includes("zhongwen")) {
      throw new Error(`未进入真实 IME 组合态: ${JSON.stringify(composingValue)}`);
    }
    await page.keyboard.press("Enter");
    if (await sendCount() !== before) {
      throw new Error("IME 组合过程中按回车把半截草稿发出去了(isComposing 守卫失效)");
    }
    // 组合结束(选词落定)→ 提交组合文本,退出组合态。
    await cdp.send("Input.insertText", { text: "中文候选" });
    await cdp.send("Input.imeSetComposition", { text: "", selectionStart: -1, selectionEnd: -1 });
  } finally {
    await cdp.detach().catch(() => {});
  }

  // ③ 组合结束后 Enter 正常发送,且载荷文本精确。
  await composer.fill("组合已结束可以发送");
  await page.keyboard.press("Enter");
  const sends = await page.evaluate(() => window.__sends);
  if (sends.length !== before + 1) {
    throw new Error(`组合结束后的 Enter 未发送(或多发): ${sends.length - before} 次`);
  }
  if (sends[sends.length - 1].text !== "组合已结束可以发送") {
    throw new Error(`发送载荷文本不精确: ${JSON.stringify(sends[sends.length - 1])}`);
  }
  if (await value() !== "") throw new Error("发送后草稿未清空");
});

// ── T23 会话内切模型 ─────────────────────────────────────────────────────────
// 用户可见事实:点顶栏模型名 → 菜单弹出 → 点另一个模型 → 真的切过去(菜单关闭、
// 顶栏显示新模型、上层收到精确 model id);标了「暂不可用」的模型点不动、也不会被
// 静默切过去。前半段守的是 2026-07-18 附件事故那一类(Radix 菜单项受信点击的
// post-dispatch 副作用被同步卸载杀死),jsdom 的 fireEvent 走不出这条真实序列。
await check("T23 顶栏切模型:受信点选生效并回显,降级模型点不动", async () => {
  const fixture = await page.evaluate(() => window.__modelFixture);
  const { markers, ids } = fixture;
  const modelRoot = page.locator("#model-selector-root");
  const trigger = modelRoot.getByRole("button", { name: "选择对话模型" });
  await trigger.waitFor({ state: "visible", timeout: 3000 });
  if (!(await trigger.textContent())?.includes(markers.current)) {
    throw new Error(`触发器未显示当前模型: ${JSON.stringify(await trigger.textContent())}`);
  }

  // ① 受信点击展开:三个候选都在,降级项带「暂不可用」徽记(用户看得见为什么不能选)。
  await trigger.click();
  const targetItem = page.getByRole("menuitem", { name: new RegExp(markers.target) });
  const degradedItem = page.getByRole("menuitem", { name: new RegExp(markers.degraded) });
  await targetItem.waitFor({ state: "visible", timeout: 3000 });
  await degradedItem.waitFor({ state: "visible", timeout: 3000 });
  if (!(await degradedItem.textContent())?.includes("暂不可用")) {
    throw new Error("降级模型没有「暂不可用」徽记(用户无从判断为何选不了)");
  }

  // ② 点另一个模型:上层收到精确 id、菜单关闭、触发器回显新模型。
  //    这三件事都是 select 之后才发生的副作用 —— 菜单项在派发中被卸载就会全丢。
  await targetItem.click();
  await targetItem.waitFor({ state: "hidden", timeout: 3000 });
  const picks = await page.evaluate(() => window.__modelPicks);
  if (JSON.stringify(picks) !== JSON.stringify([ids.target])) {
    throw new Error(`onSelect 收到的 model id 不精确: ${JSON.stringify(picks)}`);
  }
  const afterLabel = await trigger.textContent();
  if (!afterLabel?.includes(markers.target)) {
    throw new Error(`切换后触发器仍未回显新模型: ${JSON.stringify(afterLabel)}`);
  }

  // ③ 降级模型:真浏览器里点不动(生产 CSS data-[disabled]:pointer-events-none),
  //    受信点击落在菜单容器上 → 不切模型、也不误关菜单。
  await trigger.click();
  await degradedItem.waitFor({ state: "visible", timeout: 3000 });
  const degradedState = await degradedItem.evaluate((el) => ({
    ariaDisabled: el.getAttribute("aria-disabled"),
    pointerEvents: getComputedStyle(el).pointerEvents,
  }));
  if (degradedState.ariaDisabled !== "true") {
    throw new Error("降级模型未对读屏/键盘用户暴露 aria-disabled");
  }
  if (degradedState.pointerEvents !== "none") {
    throw new Error(`降级模型仍可接收指针事件: pointer-events=${degradedState.pointerEvents}`);
  }
  const box = await degradedItem.boundingBox();
  if (!box) throw new Error("降级模型不可见");
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  const picksAfter = await page.evaluate(() => window.__modelPicks);
  if (picksAfter.length !== picks.length) {
    throw new Error(`点降级模型把会话切过去了: ${JSON.stringify(picksAfter)}`);
  }
  await degradedItem.waitFor({ state: "visible", timeout: 1000 });
  await page.keyboard.press("Escape");
  await degradedItem.waitFor({ state: "hidden", timeout: 3000 });
  if (!(await trigger.textContent())?.includes(markers.target)) {
    throw new Error("降级项交互后触发器显示的模型被改掉了");
  }
});

// ── T24 markdown 富块:mermaid ────────────────────────────────────────────────
// 助手回复几乎全部经 markdown,而 ```mermaid 是 MarkdownImpl 里一条完全独立的分支
// (dynamic import → parse → render → dangerouslySetInnerHTML),此前零测试。
// jsdom 没有 SVG 布局,画不出也量不了 —— 只有真浏览器能证明"图真的出来了"。
await check("T24 mermaid 有效语法真出 SVG、半截语法回退可读源码不白屏", async () => {
  const ok = page.getByTestId("mermaid-ok");
  const broken = page.getByTestId("mermaid-broken");

  // ① 有效图:等到真 <svg> 落地(动态 import mermaid + render 是异步的,轮询等落定)。
  // RichBlockToolbar 自带 3 个 Lucide 图标 <svg>,限定在 [data-testid="mermaid-diagram"] 内取真流程图 SVG。
  const svg = ok.getByTestId("mermaid-diagram").locator("svg");
  await svg.waitFor({ state: "attached", timeout: 20000 });
  const okState = await ok.evaluate((el) => {
    const node = el.querySelector('[data-testid="mermaid-diagram"] svg');
    const rect = node?.getBoundingClientRect();
    return {
      text: (el.textContent ?? "").trim(),
      width: rect?.width ?? 0,
      height: rect?.height ?? 0,
      svgText: node?.textContent ?? "",
    };
  });
  if (okState.text.includes("图表渲染中")) throw new Error("有效 mermaid 仍卡在渲染中占位");
  if (okState.width < 10 || okState.height < 10) {
    throw new Error(`mermaid SVG 没有真实尺寸: ${okState.width}×${okState.height}(用户看到的是空白框)`);
  }
  // 出的是这张图,不是随便一个 <svg>(节点文案来自源码)。
  if (!okState.svgText.includes("MERMAIDOKSTART") || !okState.svgText.includes("MERMAIDOKEND")) {
    throw new Error(`mermaid 出的图不含源码里的节点: ${JSON.stringify(okState.svgText.slice(0, 120))}`);
  }

  // ② 半截/无效语法:回退成可读源码,不留占位、不白屏。
  await broken.locator("pre").waitFor({ state: "visible", timeout: 20000 });
  const brokenState = await broken.evaluate((el) => ({
    text: (el.textContent ?? "").trim(),
    pre: el.querySelector("pre")?.textContent ?? "",
    svgs: el.querySelectorAll("svg").length,
  }));
  if (brokenState.text.includes("图表渲染中")) throw new Error("无效 mermaid 永远停在渲染中占位");
  if (!brokenState.pre.includes("MERMAIDBROKENSOURCE")) {
    throw new Error(`无效 mermaid 未回退出原始源码: ${JSON.stringify(brokenState.pre.slice(0, 120))}`);
  }
  if (brokenState.svgs !== 0) throw new Error("无效 mermaid 仍渲染了图(应只回退源码)");

  // ②·5 OCV5-976: 宽横向流程图点全屏放大预览时，SVG 必须按真实几何尺寸铺开（不得塌缩成 300px），
  //      且放大/缩小/适应窗口控制真实改变渲染尺寸，全屏副本 id 与行内隔离。
  const wide = page.getByTestId("mermaid-wide");
  await wide.getByTestId("mermaid-diagram").locator("svg").waitFor({ state: "attached", timeout: 20000 });
  const inlineWideId = await wide.getByTestId("mermaid-diagram").locator("svg").getAttribute("id");
  await wide.getByRole("button", { name: "全屏放大预览" }).click();
  const fsDialog = page.getByRole("dialog", { name: "流程图预览" });
  await fsDialog.waitFor({ state: "visible", timeout: 5000 });
  const fsMetrics = await fsDialog.evaluate((el) => {
    const vp = el.querySelector('[data-testid="mermaid-fullscreen-viewport"]');
    const svgEl = el.querySelector('[data-testid="mermaid-fullscreen-stage"] svg');
    const vpRect = vp?.getBoundingClientRect();
    const svgRect = svgEl?.getBoundingClientRect();
    return {
      vpWidth: vpRect?.width ?? 0,
      svgWidth: svgRect?.width ?? 0,
      svgHeight: svgRect?.height ?? 0,
      svgId: svgEl?.getAttribute("id") ?? "",
    };
  });
  if (fsMetrics.svgId === inlineWideId) {
    throw new Error(`全屏流程图与行内 SVG 共用 id=${fsMetrics.svgId}（会导致 marker/style 冲突）`);
  }
  if (fsMetrics.svgWidth < fsMetrics.vpWidth * 0.7 || fsMetrics.svgWidth < 600) {
    throw new Error(
      `宽流程图全屏预览塌缩过小: svgWidth=${fsMetrics.svgWidth.toFixed(1)}, vpWidth=${fsMetrics.vpWidth.toFixed(1)}`,
    );
  }
  // 点击「放大」真实增大 SVG 渲染宽度
  await fsDialog.getByRole("button", { name: "放大" }).click();
  const zoomedWidth = await fsDialog.evaluate(() => {
    const svgEl = document.querySelector('[data-testid="mermaid-fullscreen-stage"] svg');
    return svgEl?.getBoundingClientRect().width ?? 0;
  });
  if (zoomedWidth <= fsMetrics.svgWidth + 20) {
    throw new Error(`点击放大后流程图未变大: before=${fsMetrics.svgWidth.toFixed(1)}, after=${zoomedWidth.toFixed(1)}`);
  }
  // 关闭弹窗以便后续 body 顶层残留检查
  await fsDialog.getByRole("button", { name: "关闭全屏预览" }).click();
  await fsDialog.waitFor({ state: "hidden", timeout: 5000 });

  // ③ 富块不许往 <body> 顶层塞节点。mermaid 对坏输入调 render 会把 "Syntax error"
  //    图挂到 body 上并残留(用户看到一个飘在页面上的红叉图),生产代码靠先 parse 挡住。
  //    这里不认 mermaid 的内部命名(实现细节,换版本就漂),只认"body 顶层多出了不属于
  //    harness 挂载点的东西"—— 实测:摘掉 parse 守卫,这里就多出一个 div#dmmdrj。
  const strays = await page.evaluate(() =>
    Array.from(document.body.children)
      .filter((el) => el.tagName !== "SCRIPT" && el.id !== "root" && !el.id.endsWith("-root"))
      .map((el) => `${el.tagName.toLowerCase()}#${el.id || "(no-id)"}`),
  );
  if (strays.length > 0) {
    throw new Error(`markdown 富块把节点注入了 <body> 顶层: ${JSON.stringify(strays)}`);
  }
});

async function assertContainerPreviewFillsViewport(page, expectedDevice, width, height, top = 0) {
  const dialog = page.getByRole("dialog", { name: "容器网页预览与元素评论" });
  await dialog.waitFor({ state: "visible", timeout: 3000 });
  const active = dialog.getByRole("button", { name: `${expectedDevice}预览` });
  if ((await active.getAttribute("aria-pressed")) !== "true") {
    throw new Error(`访问端未自动选择${expectedDevice}预览`);
  }
  const viewport = dialog.getByTestId("container-preview-viewport");
  await waitForAnimationsSettled(viewport);
  const box = await viewport.boundingBox();
  if (!box) throw new Error("容器预览没有可测量画布");
  if (
    Math.abs(box.x) > 1 ||
    Math.abs(box.y - top) > 1 ||
    Math.abs(box.width - width) > 1 ||
    Math.abs(box.height - height) > 1
  ) {
    throw new Error(`容器预览未铺满:${JSON.stringify(box)}，期望 0,${top} ${width}×${height}`);
  }
  if ((await viewport.getAttribute("data-fullscreen")) !== "true") {
    throw new Error("匹配访问端的预览未进入 fullscreen 布局");
  }
  const overflow = await dialog.evaluate((node) => {
    const shell = node.querySelector(".preview-shell");
    return {
      dialog: node.scrollWidth > node.clientWidth,
      shell: shell instanceof HTMLElement && shell.scrollWidth > shell.clientWidth,
    };
  });
  if (overflow.dialog || overflow.shell) {
    throw new Error(`全屏预览自身产生横向溢出:${JSON.stringify(overflow)}`);
  }

  const reveal = dialog.getByRole("button", { name: "显示预览控制" });
  await reveal.waitFor({ state: "visible", timeout: 4500 });
  if (await dialog.getByRole("button", { name: "关闭网页预览" }).count()) {
    throw new Error("空闲后顶部控制栏仍在遮挡预览");
  }
  if (await dialog.getByRole("button", { name: "评论" }).count()) {
    throw new Error("空闲后底部工具栏仍在遮挡预览");
  }

  const revealBox = await reveal.boundingBox();
  if (
    !revealBox ||
    revealBox.width < TOUCH_MIN ||
    revealBox.height < TOUCH_MIN ||
    revealBox.x < 0 ||
    revealBox.y < top ||
    revealBox.x + revealBox.width > width + 1 ||
    revealBox.y + revealBox.height > top + height + 1
  ) {
    throw new Error(`控制唤醒按钮尺寸或安全区位置不合格:${JSON.stringify(revealBox)}`);
  }

  const previewFrame = dialog.frameLocator("iframe");
  await previewFrame.getByRole("button", { name: "预览页面测试按钮" }).click();
  if ((await previewFrame.locator("body").getAttribute("data-clicked")) !== "true") {
    throw new Error("收起控件后 iframe 页面没有收到真实点击");
  }
  if (await dialog.getByRole("button", { name: "关闭网页预览" }).count()) {
    throw new Error("点击预览页面意外展开了控制栏");
  }

  await reveal.click();
  const closeBox = await dialog.getByRole("button", { name: "关闭网页预览" }).boundingBox();
  if (!closeBox || closeBox.width < TOUCH_MIN || closeBox.height < TOUCH_MIN) {
    throw new Error(`恢复后的关闭控件触控尺寸不足:${JSON.stringify(closeBox)}`);
  }
  await dialog.getByRole("button", { name: `${expectedDevice}预览` }).waitFor({
    state: "visible",
    timeout: 1000,
  });
  await dialog.getByRole("button", { name: "评论" }).waitFor({
    state: "visible",
    timeout: 1000,
  });
}

// 预览用例过去用 page.setContent() 就地摧毁主 harness 页面(#root 与全部
// timeline 根节点随之消失),之后任何依赖主 harness 的新用例都会静默失效 ——
// 在空页面上做"缺席断言"更是恒真。改成独立 context/page,主 harness 保持完好。
const previewContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
const previewPage = await previewContext.newPage();
watchRuntimeErrors(previewPage, "preview");
// 走同一个 http 源(而不是 setContent + about:blank),字体/遥测才能命中与主 harness
// 相同的 stub 路由;否则相对 URL 在 about:blank 下直接抛错,又变成 console.error 噪声。
const previewUrl = "http://127.0.0.1/__openclaude_browser_preview__";
await previewPage.route("**/*", serveBuiltAsset);
await previewPage.route(previewUrl, (route) => route.fulfill({
  status: 200,
  contentType: "text/html",
  body: previewHtml,
}));
await previewPage.goto(previewUrl);

await check("T16 移动全屏预览空闲收起控件且不吞页面触控", async () => {
  screenshotPage = previewPage;
  await previewPage.setViewportSize({ width: 390, height: 844 });
  await previewPage.evaluate(() => {
    document.documentElement.style.setProperty("--oc-visual-offset-top", "24px");
    document.documentElement.style.setProperty("--oc-visual-height", "780px");
    window.__mountContainerPreview();
  });
  await assertContainerPreviewFillsViewport(previewPage, "移动", 390, 780, 24);
  await previewPage.evaluate(() => window.__unmountContainerPreview());
});

await check("T17 PC 全屏预览空闲收起控件且可按需恢复", async () => {
  screenshotPage = previewPage;
  await previewPage.setViewportSize({ width: 1440, height: 900 });
  await previewPage.evaluate(() => {
    document.documentElement.style.removeProperty("--oc-visual-offset-top");
    document.documentElement.style.removeProperty("--oc-visual-height");
    window.__mountContainerPreview();
  });
  await assertContainerPreviewFillsViewport(previewPage, "桌面", 1440, 900);
  await previewPage.evaluate(() => window.__unmountContainerPreview());
});

// ── T25 移动整页布局 ─────────────────────────────────────────────────────────
// 已有的移动覆盖(T13 工具卡 375px / T15 Ask UI / T16 预览)都是单组件,整页的
// 顶栏拥挤与正文横向溢出**没人看**。而聊天滚动区是 overflow-x-hidden:超出视口的
// 内容不是"可以滑过去看",是**直接被裁掉、用户永远看不到**。
const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
const mobilePage = await mobileContext.newPage();
watchRuntimeErrors(mobilePage, "mobile");
const mobileUrl = "http://127.0.0.1/__openclaude_browser_mobile__";
await mobilePage.route("**/*", serveBuiltAsset);
await mobilePage.route(mobileUrl, (route) => route.fulfill({
  status: 200,
  contentType: "text/html",
  body: mobileHtml,
}));
await mobilePage.goto(mobileUrl);

await check("T25 390×844 整页:顶栏入口不被挤出、宽正文不被裁、发送区可用", async () => {
  screenshotPage = mobilePage;
  const scroll = mobilePage.getByTestId("mobile-chat-scroll");
  await scroll.waitFor({ state: "visible", timeout: 5000 });
  // 正文渲染完(markdown 懒块 + 工具卡)再量几何:轮询只改"什么时候读",不放宽"读到什么"。
  await mobilePage.getByText("MOBILE_ASSISTANT_TAIL_MARKER").waitFor({ state: "visible", timeout: 10000 });

  // ① 整页不产生横向滚动(线上 body/#root 都是 overflow:hidden,这里量的是布局本身)。
  const pageWidth = await mobilePage.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (pageWidth.scrollWidth > pageWidth.clientWidth + 1) {
    throw new Error(`整页横向溢出: scrollWidth=${pageWidth.scrollWidth} > clientWidth=${pageWidth.clientWidth}`);
  }

  // ② 聊天区里超出视口的内容必须落在自己的横向滚动区内(那是"能滑着看完"),
  //    否则就是被 overflow-x-hidden 裁掉的不可达内容。
  const clipped = await mobilePage.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const scroller = document.querySelector('[data-testid="mobile-chat-scroll"]');
    if (!scroller) return { error: "找不到聊天滚动区" };
    const scrollable = (el) => {
      const ox = getComputedStyle(el).overflowX;
      return ox === "auto" || ox === "scroll";
    };
    const offenders = [];
    for (const el of scroller.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      if (r.left >= -1 && r.right <= vw + 1) continue;
      // 自己或某层祖先是显式横向滚动区,且该滚动区本身在视口内 → 用户滑得到,放行。
      let host = el;
      let reachable = false;
      while (host && host !== scroller) {
        if (scrollable(host)) {
          const hr = host.getBoundingClientRect();
          if (hr.left >= -1 && hr.right <= vw + 1) {
            reachable = true;
            break;
          }
        }
        host = host.parentElement;
      }
      if (reachable) continue;
      offenders.push({
        tag: el.tagName.toLowerCase(),
        cls: String(el.className).slice(0, 80),
        left: Math.round(r.left),
        right: Math.round(r.right),
        text: (el.textContent ?? "").trim().slice(0, 60),
      });
    }
    return { vw, count: offenders.length, sample: offenders.slice(0, 4) };
  });
  if (clipped.error) throw new Error(clipped.error);
  if (clipped.count > 0) {
    throw new Error(
      `聊天区有 ${clipped.count} 处内容溢出视口且不在横向滚动区内(移动端被裁掉看不见): ` +
        JSON.stringify(clipped.sample),
    );
  }

  // ③ 顶栏与输入坞底栏入口全在 390px 视口内（OCV5-843/844/862/872/1068：余额/站内信迁侧栏底，
  //    顶栏移除专家选择胶囊后扶正会话标题，会话内查找收敛在顶栏「更多操作」菜单，模型选择迁输入坞底栏）。
  const mobileHeader = mobilePage.locator('[data-product-entry-scope="chat-header"]');
  if ((await mobileHeader.getByTestId("chat-agent-chip").count()) !== 0) {
    throw new Error("移动端顶栏仍残留已移除的 chat-agent-chip (OCV5-1068)");
  }
  const headerEntries = [
    [mobileHeader.getByRole("button", { name: "打开菜单" }), "汉堡(唯一的移动侧栏入口)"],
    [mobileHeader.getByTestId("chat-session-title"), "顶栏会话标题"],
    [mobileHeader.getByTestId("header-overflow-trigger"), "顶栏更多操作(含会话内查找)"],
    [mobilePage.getByRole("button", { name: "选择对话模型" }), "底栏模型选择器"],
  ];
  for (const [locator, human] of headerEntries) {
    const box = await locator.boundingBox();
    if (!box) throw new Error(`顶栏/底栏「${human}」不可见`);
    if (box.x < 0 || box.x + box.width > 390 + 1) {
      throw new Error(`顶栏/底栏「${human}」被挤出视口: x=${Math.round(box.x)} w=${Math.round(box.width)}`);
    }
  }
  await mobileHeader.getByTestId("header-overflow-trigger").click();
  const findItem = mobilePage.getByRole("menuitem", { name: /会话内查找/ });
  await findItem.waitFor({ state: "visible", timeout: 3000 });
  await findItem.click();
  await findItem.waitFor({ state: "hidden", timeout: 3000 });
  if ((await mobilePage.evaluate(() => window.__mobilePage.findOpens)) !== 1) {
    throw new Error("移动端顶栏「更多操作」里的会话内查找点击未生效");
  }

  // ④ 三个关键入口真的按得动(受信点击 + 可观测结果),不是"渲染出来就算"。
  await mobilePage.getByRole("button", { name: "打开菜单" }).click();
  if ((await mobilePage.evaluate(() => window.__mobilePage.navOpens)) !== 1) {
    throw new Error("移动端汉堡点了没反应(侧栏抽屉打不开)");
  }
  const mobileAttach = mobilePage.locator('label[aria-label="添加附件"]');
  await mobileAttach.waitFor({ state: "visible", timeout: 3000 });
  const attachBox = await mobileAttach.boundingBox();
  if (!attachBox) throw new Error("移动端添加附件入口不可见");
  if (attachBox.x < 0 || attachBox.x + attachBox.width > 390 + 1) {
    throw new Error(`移动端添加附件被挤出视口: x=${Math.round(attachBox.x)} w=${Math.round(attachBox.width)}`);
  }
  // OCV5-992 / OCV5-998：「+」已升级为统一上下文与工作区增强菜单（内置技能/最近会话/资料库/网站构建模式），
  // 在移动端同样可用且不超出 390px 视口；同时严格不残留重复的「添加附件」「本地文件」菜单项（附件唯一入口是一级回形针）。
  const mobilePlus = mobilePage.getByRole("button", { name: "更多选项" });
  const plusBox = await mobilePlus.boundingBox();
  if (!plusBox) throw new Error("移动端「+」更多选项入口不可见");
  if (plusBox.x < 0 || plusBox.x + plusBox.width > 390 + 1) {
    throw new Error(`移动端「+」被挤出视口: x=${Math.round(plusBox.x)} w=${Math.round(plusBox.width)}`);
  }
  if ((await mobilePlus.getAttribute("title")) !== "更多选项") {
    throw new Error(`移动端「+」title 漂移: ${await mobilePlus.getAttribute("title")}`);
  }
  if (!(await mobilePlus.isEnabled())) {
    throw new Error("移动端「+」应可打开内置能力与资源菜单");
  }
  await mobilePlus.click();
  const plusMenu = mobilePage.getByTestId("composer-plus-menu-content");
  await plusMenu.waitFor({ state: "visible", timeout: 3000 });
  const plusMenuBox = await plusMenu.boundingBox();
  if (!plusMenuBox || plusMenuBox.x < -1 || plusMenuBox.x + plusMenuBox.width > 390 + 1) {
    throw new Error(`移动端「+」弹层超出 390px 视口: ${JSON.stringify(plusMenuBox)}`);
  }
  for (const tid of [
    "composer-menu-skills",
    "composer-menu-plugins",
    "composer-menu-recent-tasks",
    "composer-menu-library",
    "composer-menu-website-mode",
  ]) {
    if ((await plusMenu.getByTestId(tid).count()) !== 1) {
      throw new Error(`移动端「+」菜单缺少内置项 ${tid}`);
    }
  }
  if (
    (await plusMenu.getByRole("menuitem", { name: "添加附件" }).count()) !== 0 ||
    (await plusMenu.getByTestId("composer-menu-local-files").count()) !== 0 ||
    (await plusMenu.getByText("本地文件", { exact: true }).count()) !== 0
  ) {
    throw new Error("移动端「+」菜单仍残留重复的附件/本地文件项");
  }
  await mobilePage.keyboard.press("Escape");
  await plusMenu.waitFor({ state: "hidden", timeout: 3000 });

  const box = await mobilePage.getByRole("textbox").boundingBox();
  if (!box) throw new Error("输入框不可见");
  await mobilePage.getByRole("textbox").fill("MOBILE_SEND_MARKER");
  const send = mobilePage.getByRole("button", { name: "发送" });
  const sendBox = await send.boundingBox();
  if (!sendBox) throw new Error("发送按钮不可见");
  if (sendBox.x + sendBox.width > 390 + 1) {
    throw new Error(`发送按钮被挤出视口: right=${Math.round(sendBox.x + sendBox.width)}`);
  }
  await send.click();
  const sends = await mobilePage.evaluate(() => window.__mobilePage.sends);
  if (JSON.stringify(sends) !== JSON.stringify([{ text: "MOBILE_SEND_MARKER", mediaCount: 0 }])) {
    throw new Error(`移动端发送结果漂移: ${JSON.stringify(sends)}`);
  }
});

// ── T68 触屏动作行折叠(messages 审计 M-03)──────────────────────────────────────
// 触屏没有 hover:此前每条消息下方常显整排 44px 动作图标(助手 5 个、用户 3 个)+ 状态标签,
// 长会话里 1 行正文配 3 行 chrome。OCV5-295:助手复制常显，其余动作默认收进「更多操作」。
// OCV5-359:助手「更多操作」是真下拉菜单(Radix Portal,role=menu/menuitem),不再是行内展开开关。
// jsdom 无 CSS 量不出"看得见/看不见",这里在 (hover:none) 真生效的 390×844 上下文里量。
await check("T68 390px 触屏:助手一击复制原文，更多菜单默认关闭且纯文本复制完整，用户动作可展开", async () => {
  screenshotPage = mobilePage;
  const hoverNone = await mobilePage.evaluate(() => matchMedia("(hover: none)").matches);
  if (!hoverNone) throw new Error("移动上下文未仿真 (hover: none),本用例前提不成立(hasTouch 丢了?)");

  // ① 历史用户行:默认折叠 —— 开关可见且 ≥44px,整排动作(复制)不可见(display:none,不只是透明)。
  const userRow = mobilePage.getByTestId("user-row").first();
  const userToggle = userRow.getByRole("button", { name: "更多操作" });
  await userToggle.waitFor({ state: "visible", timeout: 5000 });
  const toggleBox = await userToggle.boundingBox();
  if (!toggleBox || toggleBox.height < TOUCH_MIN || toggleBox.width < TOUCH_MIN) {
    throw new Error(`「更多操作」开关触控靶不足 44px: ${JSON.stringify(toggleBox)}`);
  }
  if ((await userToggle.getAttribute("aria-expanded")) !== "false") {
    throw new Error("历史用户行的动作行默认应折叠(aria-expanded=false)");
  }
  const userCopy = userRow.getByRole("button", { name: "复制", exact: true });
  if (await userCopy.isVisible()) {
    throw new Error("触屏下用户行的整排动作在未点开时就常显(M-03 回归)");
  }
  const rowActions = await userRow.evaluate((node) => {
    // 折叠态下整条动作区只该有开关这一排:量开关所在容器的高度。
    const toggle = node.querySelector('button[aria-label="更多操作"]');
    const container = toggle?.parentElement;
    return container ? container.getBoundingClientRect().height : -1;
  });
  if (rowActions < 0 || rowActions > 48) {
    throw new Error(`折叠态动作区应只有一排 44px 开关,实测高度 ${rowActions}px`);
  }

  // ② 受信点击开关 → 整排展开,每个动作 ≥44px;再点「收起操作」恢复折叠。
  await userToggle.click();
  await userCopy.waitFor({ state: "visible", timeout: 3000 });
  const copyBox = await userCopy.boundingBox();
  if (!copyBox || copyBox.height < TOUCH_MIN || copyBox.width < TOUCH_MIN) {
    throw new Error(`展开后动作按钮触控靶不足 44px: ${JSON.stringify(copyBox)}`);
  }
  const collapse = userRow.getByRole("button", { name: "收起操作" });
  if ((await collapse.getAttribute("aria-expanded")) !== "true") {
    throw new Error("点开后开关应报告 aria-expanded=true");
  }
  await collapse.click();
  await userCopy.waitFor({ state: "hidden", timeout: 3000 });
  if ((await userRow.getByRole("button", { name: "更多操作" }).getAttribute("aria-expanded")) !== "false") {
    throw new Error("收起后开关应回到 aria-expanded=false");
  }

  // ③ OCV5-295: every completed assistant has one-click copy, including the tail.
  // Clipboard is Chromium's real API; neither writeText nor the formatter is stubbed.
  await mobileContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1" });
  const wideAssistant = mobilePage.getByTestId("assistant-row").filter({ hasText: "MOBILE_ASSISTANT_TAIL_MARKER" });
  // 等到可见再判（OCV5-408）：上面刚收起用户行、授予剪贴板权限，CI 慢时这一行的动作区可能还在重渲染，
  // 瞬时 isVisible() 会偶发判为不可见。仍要求 3s 内可见，超时就是真回归，并带上该行按钮现状。
  const wideCopy = wideAssistant.getByRole("button", { name: "复制", exact: true }).last();
  try {
    await wideCopy.waitFor({ state: "visible", timeout: 3000 });
  } catch {
    const actions = await wideAssistant
      .evaluate((node) =>
        [...node.querySelectorAll("button")]
          .map((b) => `${b.getAttribute("aria-label") ?? b.textContent?.trim()}:${b.checkVisibility() ? "visible" : "hidden"}`)
          .join(", "),
      )
      .catch((e) => `row unavailable: ${e.message}`);
    throw new Error(`之前完成态宽内容助手行的一击复制入口消失(3s 内未出现;该行按钮:${actions})`);
  }
  const assistantRow = mobilePage.getByTestId("assistant-row").filter({ hasText: "MOBILE-ASSISTANT-COPY-FIXTURE" });
  const assistantCopy = assistantRow.getByRole("button", { name: "复制", exact: true });
  // 不用 getByRole:模态菜单打开时 Radix 给菜单外节点挂 aria-hidden,按 role 找不到触发按钮,
  // 而这里正要读它打开态的 aria-expanded。
  const assistantToggle = assistantRow.locator('button[aria-label="更多操作"]');
  // 菜单渲染在 Portal 里(不在 assistantRow 之下),按页面级 role=menu 定位。
  const assistantMenu = mobilePage.getByRole("menu");
  const plainCopy = assistantMenu.getByRole("menuitem", { name: "复制纯文本" });
  await assistantCopy.waitFor({ state: "visible", timeout: 5000 });
  for (const button of [assistantCopy, assistantToggle]) {
    const box = await button.boundingBox();
    if (!box || box.height < TOUCH_MIN || box.width < TOUCH_MIN) {
      throw new Error(`助手常显动作触控靶不足44px: ${JSON.stringify(box)}`);
    }
  }
  if ((await assistantToggle.getAttribute("aria-expanded")) !== "false" || await plainCopy.isVisible()) {
    throw new Error("末条助手更多菜单应默认关闭，复制纯文本不得常显");
  }
  const expectedCopy = await mobilePage.evaluate(() => window.__mobilePage.copyFixture);
  async function copyAndRead(button, expected, label) {
    // Reset to a sentinel so stale clipboard contents cannot make a broken click pass.
    await mobilePage.evaluate(() => navigator.clipboard.writeText("T68-NOT-COPIED"));
    await button.click();
    await mobilePage.waitForFunction(async (text) => await navigator.clipboard.readText() === text, expected, { timeout: 3000 });
    const actual = await mobilePage.evaluate(() => navigator.clipboard.readText());
    if (actual !== expected) throw new Error(`${label} 剪贴板全文不一致: ${JSON.stringify(actual)}`);
  }
  await copyAndRead(assistantCopy, expectedCopy.raw, "助手原文复制");
  await assistantToggle.click();
  await plainCopy.waitFor({ state: "visible", timeout: 3000 });
  await waitForAnimationsSettled(plainCopy);
  const plainBox = await plainCopy.boundingBox();
  if (!plainBox || plainBox.height < TOUCH_MIN || plainBox.width < TOUCH_MIN) {
    throw new Error(`纯文本复制触控靶不足44px: ${JSON.stringify(plainBox)}`);
  }
  if ((await assistantToggle.getAttribute("aria-expanded")) !== "true") {
    throw new Error("助手更多菜单打开后 aria-expanded 应为 true");
  }
  // 选中菜单项即执行并关闭菜单,焦点回到触发按钮。
  await copyAndRead(plainCopy, expectedCopy.plain, "助手纯文本复制");
  await assistantMenu.waitFor({ state: "hidden", timeout: 3000 });
  if ((await assistantToggle.getAttribute("aria-expanded")) !== "false") {
    throw new Error("助手菜单关闭后 aria-expanded 没有恢复 false");
  }
  // Esc 也能关:再开一次,按 Esc,菜单消失。
  await assistantToggle.click();
  await plainCopy.waitFor({ state: "visible", timeout: 3000 });
  await mobilePage.keyboard.press("Escape");
  await assistantMenu.waitFor({ state: "hidden", timeout: 3000 });
  if ((await assistantToggle.getAttribute("aria-expanded")) !== "false") {
    throw new Error("Esc 关闭助手菜单后 aria-expanded 没有恢复 false");
  }
  // T25 corroboration: wrapping must not hide or truncate the user's long token.
  const expectedUser = "MOBILE_LONG_TOKEN_MARKER_aG9yaXpvbnRhbC1vdmVyZmxvdy1yZWdyZXNzaW9uLWNhbmFyeS12ZXJ5LWxvbmctdW5icm9rZW4tdG9rZW4";
  if (await userRow.getByTestId("message-text").textContent() !== expectedUser) {
    throw new Error("用户长串正文被截断");
  }
  await userRow.getByRole("button", { name: "更多操作" }).click();
  await copyAndRead(userCopy, expectedUser, "用户长串复制");
  await userRow.getByRole("button", { name: "收起操作" }).click();
});

await check("T43 移动端首次上滑立即解除贴底，内容再长不回弹", async () => {
  screenshotPage = mobilePage;
  const scroll = mobilePage.getByTestId("mobile-chat-scroll");
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForFunction(() => {
    const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
    // The old rows already overflow: wait for this growth's real Markdown,
    // not just its raw-text Suspense fallback, before sampling touch geometry.
    return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 200 &&
      Array.from(node.querySelectorAll('[data-chat-virtual-key="mobile-grow-0"] .prose p')).some(
        (paragraph) => paragraph.textContent === "MOBILE_GROW_0_35 触控滚动高度增长回归样本。",
      );
  }, null, { timeout: 5000 });
  // grow 后 layout 可能还在涨高；反复 armSticky 直到真贴底，避免 12px 级竞态。
  await mobilePage.waitForFunction(() => {
    window.__mobilePage.armSticky();
    const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
    if (!(node instanceof HTMLElement)) return false;
    return Math.abs(node.scrollTop - (node.scrollHeight - node.clientHeight)) <= 2;
  }, null, { timeout: 5000 });
  const before = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    height: node.scrollHeight,
    client: node.clientHeight,
  }));
  if (Math.abs(before.top - (before.height - before.client)) > 2) {
    throw new Error(`触控前未贴底: ${JSON.stringify(before)}`);
  }

  const box = await scroll.boundingBox();
  if (!box) throw new Error("移动聊天区无可触控几何");
  const cdp = await mobileContext.newCDPSession(mobilePage);
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + Math.min(180, box.height / 2));
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
  });
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x, y: y + 24, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
  });
  await mobilePage.waitForTimeout(80);
  const duringGesture = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    directManipulation: window.__mobilePage.directManipulation,
  }));
  if (!duringGesture.directManipulation) {
    throw new Error("触摸仍按住时 direct-manipulation 已被首个 scroll 事件错误释放");
  }
  await mobilePage.evaluate(() => window.__mobilePage.attemptViewportCorrection(120));
  const afterCorrection = await scroll.evaluate((node) => node.scrollTop);
  if (Math.abs(afterCorrection - duringGesture.top) > 2) {
    throw new Error(
      `触摸拖动期间 viewport correction 抢写 scrollTop: before=${duringGesture.top}, after=${afterCorrection}`,
    );
  }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x, y: y + 56, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
  });
  await mobilePage.waitForTimeout(80);
  const afterSecondMove = await scroll.evaluate((node) => node.scrollTop);
  if (afterSecondMove >= duringGesture.top - 2) {
    throw new Error(
      `触摸连续拖动未继续跟手: first=${duringGesture.top}, second=${afterSecondMove}`,
    );
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  await mobilePage.waitForTimeout(80);

  const afterGesture = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    following: window.__mobilePage.following,
    directManipulation: window.__mobilePage.directManipulation,
  }));
  if (afterGesture.top >= before.top - 2) {
    throw new Error(`触控上滑没有离开底部: before=${before.top}, after=${afterGesture.top}`);
  }
  if (afterGesture.following) {
    throw new Error("触控首次上滑后仍处于贴底态");
  }
  if (afterGesture.directManipulation) {
    throw new Error("触摸松手后 direct-manipulation 未释放");
  }

  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForTimeout(300);
  const afterGrow = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    following: window.__mobilePage.following,
  }));
  if (Math.abs(afterGrow.top - afterGesture.top) > 2) {
    throw new Error(
      `上滑后内容增长把视口拉走: gesture=${JSON.stringify(afterGesture)}, grow=${JSON.stringify(afterGrow)}`,
    );
  }
  if (afterGrow.following) throw new Error("内容增长后错误恢复贴底态");
});
await check("T63 滚轮连续上滑期间 controller 不写 scrollTop，无回弹，松开后也不补写", async () => {
  screenshotPage = mobilePage;
  const scroll = mobilePage.getByTestId("mobile-chat-scroll");
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForFunction(() => {
    const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
    return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
  }, null, { timeout: 5000 });
  await mobilePage.evaluate(() => window.__mobilePage.armSticky());
  await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
  await mobilePage.evaluate(() => { window.__mobilePage.programmaticWrites = 0; });
  const box = await scroll.boundingBox();
  if (!box) throw new Error("移动聊天区无可滚轮几何");
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await mobilePage.mouse.move(x, y);
  const before = await scroll.evaluate((node) => node.scrollTop);
  // 连续发出 12 次真实滚轮上滑。校正与真实 scroll 事件同步，不能用 Node 的
  // wait40 + 多次跨进程调用推断手势还活跃（实际曾到 303ms，已合法 quiet）。
  // 每一步都记下 scrollTop:任何一步位置比上一步更靠下(回弹)即失败。
  const tops = [];
  await scroll.evaluate((node) => {
    const samples = [];
    const waiters = new Map();
    let pending = null;
    let closed = false;
    const onWheel = (event) => { pending = { trusted: event.isTrusted, at: performance.now() }; };
    const onScroll = () => {
      if (!pending) return;
      const input = pending;
      pending = null;
      // Installed after React's native scroll listener and attachWheelFence.
      // Observe the real scroll after its transient intent mark was consumed,
      // then attempt RO-style correction in this same browser microtask.
      queueMicrotask(() => {
        if (closed) return;
        const s = {
          top: node.scrollTop,
          fence: window.__mobilePage.wheelFence,
          writes: window.__mobilePage.programmaticWrites,
          trusted: input.trusted,
          inputToScrollMs: performance.now() - input.at,
        };
        window.__mobilePage.attemptViewportCorrection(24);
        s.writesAfterCorrection = window.__mobilePage.programmaticWrites;
        const index = samples.push(s) - 1;
        const waiter = waiters.get(index);
        if (waiter) {
          clearTimeout(waiter.timer);
          waiters.delete(index);
          waiter.resolve(s);
        }
      });
    };
    node.addEventListener("wheel", onWheel, { passive: true });
    node.addEventListener("scroll", onScroll, { passive: true });
    window.__t63Gesture = {
      samples,
      take(index) {
        if (samples[index]) return Promise.resolve(samples[index]);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiters.delete(index);
            reject(new Error(`真实滚轮未产生 scroll 样本: step=${index + 1}, observed=${samples.length}`));
          }, 5000);
          waiters.set(index, { resolve, reject, timer });
        });
      },
      cleanup() {
        closed = true;
        node.removeEventListener("wheel", onWheel);
        node.removeEventListener("scroll", onScroll);
        for (const waiter of waiters.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error("滚轮探针已结束"));
        }
        delete window.__t63Gesture;
      },
    };
  });
  try {
    for (let i = 0; i < 12; i += 1) {
      const [s] = await Promise.all([
        mobilePage.evaluate((index) => window.__t63Gesture.take(index), i),
        mobilePage.mouse.wheel(0, -120),
      ]);
      if (!s.trusted) throw new Error(`滚轮不是浏览器受信输入: ${JSON.stringify(s)}`);
      if (!s.fence) throw new Error(`第 ${i + 1} 次滚轮后篱笆未保持: ${JSON.stringify(s)}`);
      if (s.writes !== 0) throw new Error(`滚轮期间出现程序化 scrollTop 写入: ${JSON.stringify(s)}`);
      if (s.writesAfterCorrection !== 0) throw new Error(`篱笆内校正写入了 scrollTop: ${JSON.stringify(s)}`);
      tops.push(s.top);
    }
    const samples = await mobilePage.evaluate(() => window.__t63Gesture.samples);
    if (samples.length !== 12) throw new Error(`真实滚轮样本数不符: ${samples.length}`);
    console.log(`[T63 real scroll samples] ${JSON.stringify(samples)}`);
  } finally {
    await mobilePage.evaluate(() => window.__t63Gesture?.cleanup());
  }
  for (let i = 1; i < tops.length; i += 1) {
    if (tops[i] > tops[i - 1] + 1) {
      throw new Error(`滚轮上滑途中回弹: step ${i} ${tops[i - 1]} → ${tops[i]} (all=${tops.join(",")})`);
    }
  }
  if (tops[tops.length - 1] >= before - 600) {
    throw new Error(`滚轮上滑未实际移动视口: before=${before}, after=${tops[tops.length - 1]}`);
  }
  const held = tops[tops.length - 1];
  // 手势停下:quiet window(且滚动已静止)释放篱笆。篱笆期间被拦下的 12 次校正
  // 全部丢弃 —— 用户已经带着位移滚过去了,事后再对齐旧锚点就是第二次可见跳动。
  await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 200);
  const after = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    fence: window.__mobilePage.wheelFence,
    following: window.__mobilePage.following,
    writes: window.__mobilePage.programmaticWrites,
  }));
  if (after.fence) throw new Error(`滚轮停止后篱笆未释放: ${JSON.stringify(after)}`);
  if (after.following) throw new Error("滚轮上滑后仍处于贴底态");
  if (Math.abs(after.top - held) > 2) {
    throw new Error(`篱笆释放后视口被补写移动: held=${held}, after=${JSON.stringify(after)}`);
  }
  if (after.writes !== 0) throw new Error(`篱笆释放后出现程序化写入: ${JSON.stringify(after)}`);
  // 篱笆已释放,校正恢复即时生效(controller 仍是唯一写手)。
  await mobilePage.evaluate(() => window.__mobilePage.attemptViewportCorrection(24));
  const corrected = await scroll.evaluate((node) => node.scrollTop);
  if (Math.abs(corrected - (after.top + 24)) > 2) {
    throw new Error(`篱笆释放后校正未即时生效: ${after.top} → ${corrected}`);
  }
  // 静止后再长内容,视口不得被拉走。
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForTimeout(300);
  const afterGrow = await scroll.evaluate((node) => node.scrollTop);
  if (Math.abs(afterGrow - corrected) > 2) {
    throw new Error(`离底静止后内容增长把视口拉走: ${corrected} → ${afterGrow}`);
  }
});
await check("T65 上滑与底部占位收起合并进同一 scroll 事件时不被当成 clamp，追加内容不回底", async () => {
  screenshotPage = mobilePage;
  const scroll = mobilePage.getByTestId("mobile-chat-scroll");
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForFunction(() => {
    const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
    return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
  }, null, { timeout: 5000 });
  // 底部先有 120px 占位(任务 HUD / 断线横幅 / 委派进度条),再贴底。
  await mobilePage.evaluate(() => window.__mobilePage.setBottomInset(120));
  await mobilePage.waitForSelector('[data-testid="mobile-bottom-inset"]');
  await mobilePage.evaluate(() => window.__mobilePage.armSticky());
  await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
  const before = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    max: node.scrollHeight - node.clientHeight,
    client: node.clientHeight,
    following: window.__mobilePage.following,
  }));
  if (Math.abs(before.top - before.max) > 2 || !before.following) {
    throw new Error(`占位在场时未贴底: ${JSON.stringify(before)}`);
  }
  // 用户上滑 40px,同一帧内占位收起(clientHeight +120 → max -120):浏览器把 scrollTop
  // 夹到新 max,scroll 事件里 scrollTop == max,与 scrollHeight 收缩 clamp 同形。
  await mobilePage.evaluate(() => window.__mobilePage.scrollUpWithCollapse(40));
  await mobilePage.waitForTimeout(120);
  const after = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    max: node.scrollHeight - node.clientHeight,
    client: node.clientHeight,
    following: window.__mobilePage.following,
  }));
  if (after.client <= before.client + 100) {
    throw new Error(`占位未收起, clientHeight 未增大: ${JSON.stringify({ before, after })}`);
  }
  if (after.following) {
    throw new Error(`上滑被 clamp 巧合吞掉, following 仍为 true: ${JSON.stringify({ before, after })}`);
  }
  // 追加内容:following=false 时流式 pin 不得把视口写回底部。
  await mobilePage.evaluate(() => { window.__mobilePage.programmaticWrites = 0; });
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForTimeout(300);
  const afterGrow = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    max: node.scrollHeight - node.clientHeight,
    following: window.__mobilePage.following,
  }));
  if (Math.abs(afterGrow.top - after.top) > 2) {
    throw new Error(`占位收起后追加内容把视口拉回底部: ${JSON.stringify({ after, afterGrow })}`);
  }
  if (afterGrow.following) throw new Error("追加内容后错误恢复贴底态");
});
await check("T66 回到底部按钮不参与滚动几何：滚轮回底时 following 只翻一次、无 clamp 回弹、按钮只切可见", async () => {
  screenshotPage = mobilePage;
  const scroll = mobilePage.getByTestId("mobile-chat-scroll");
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForFunction(() => {
    const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
    return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
  }, null, { timeout: 5000 });
  await mobilePage.evaluate(() => window.__mobilePage.armSticky());
  await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
  // 贴底态:dock 常驻挂载(它是 RO root 的子节点),只是不可见;记下此时的 scrollHeight。
  const dock = mobilePage.getByTestId("scroll-to-bottom-dock");
  const dockCount = await dock.count();
  if (dockCount !== 1) throw new Error(`贴底时 dock 未常驻挂载: count=${dockCount}`);
  const atBottom = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    height: node.scrollHeight,
    max: node.scrollHeight - node.clientHeight,
    following: window.__mobilePage.following,
    dockVisible: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible"),
    dockHeight: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getBoundingClientRect().height,
  }));
  if (!atBottom.following || Math.abs(atBottom.top - atBottom.max) > 2) {
    throw new Error(`T66 前置未贴底: ${JSON.stringify(atBottom)}`);
  }
  if (atBottom.dockVisible !== "false") throw new Error(`贴底时按钮应不可见: ${JSON.stringify(atBottom)}`);
  if (atBottom.dockHeight !== 0) throw new Error(`dock 必须零高度: ${JSON.stringify(atBottom)}`);
  const box = await scroll.boundingBox();
  if (!box) throw new Error("移动聊天区无可滚轮几何");
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await mobilePage.mouse.move(x, y);
  // 上滑 4 tick 离底 → 按钮出现。scrollHeight 不得因按钮出现而变化。
  for (let i = 0; i < 4; i += 1) {
    await mobilePage.mouse.wheel(0, -120);
    await mobilePage.waitForTimeout(40);
  }
  await mobilePage.waitForFunction(
    () => document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible") === "true",
    null,
    { timeout: 2000 },
  );
  const away = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    height: node.scrollHeight,
    following: window.__mobilePage.following,
    fence: window.__mobilePage.wheelFence,
  }));
  if (away.following) throw new Error(`上滑后仍贴底: ${JSON.stringify(away)}`);
  if (away.height !== atBottom.height) {
    throw new Error(`按钮出现改变了 scrollHeight: ${atBottom.height} → ${away.height}`);
  }
  const btn = mobilePage.getByTestId("scroll-to-bottom");
  const btnBox = await btn.boundingBox();
  if (!btnBox || btnBox.width < 30) throw new Error(`离底后按钮不可见: ${JSON.stringify(btnBox)}`);
  if (btnBox.y + btnBox.height > box.y + box.height + 1) {
    throw new Error(`按钮溢出滚动区底边: btn=${JSON.stringify(btnBox)} scroll=${JSON.stringify(box)}`);
  }
  // 篱笆仍在(离上次输入 <200ms)时滚轮回底。旧实现:following 翻真 → 按钮卸载 →
  // scrollHeight -52 → clamp scroll 事件带 hadUserIntent → 判成离底 → following 再翻假
  // → 按钮再挂载 …… 用户看到的是每次回底都弹一下。现在 following 只允许翻一次。
  await mobilePage.evaluate(() => { window.__mobilePage.followingFlips = 0; window.__mobilePage.programmaticWrites = 0; });
  const tops = [];
  for (let i = 0; i < 8; i += 1) {
    await mobilePage.mouse.wheel(0, 120);
    await mobilePage.waitForTimeout(40);
    tops.push(await scroll.evaluate((node) => node.scrollTop));
  }
  await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 200);
  const back = await scroll.evaluate((node) => ({
    top: node.scrollTop,
    height: node.scrollHeight,
    max: node.scrollHeight - node.clientHeight,
    following: window.__mobilePage.following,
    flips: window.__mobilePage.followingFlips,
    fence: window.__mobilePage.wheelFence,
    writes: window.__mobilePage.programmaticWrites,
    dockVisible: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible"),
    dockCount: document.querySelectorAll('[data-testid="scroll-to-bottom-dock"]').length,
  }));
  if (back.fence) throw new Error(`回底静止后篱笆未释放: ${JSON.stringify(back)}`);
  if (Math.abs(back.top - back.max) > 2) throw new Error(`滚轮回底未到底: ${JSON.stringify(back)}`);
  if (!back.following) throw new Error(`回底后未恢复贴底: ${JSON.stringify(back)}`);
  if (back.flips !== 1) {
    throw new Error(`回底过程 following 翻转 ${back.flips} 次(应恰好 1 次): tops=${tops.join(",")} ${JSON.stringify(back)}`);
  }
  if (back.height !== atBottom.height) {
    throw new Error(`回底后 scrollHeight 变化(按钮参与了几何): ${atBottom.height} → ${back.height}`);
  }
  for (let i = 1; i < tops.length; i += 1) {
    if (tops[i] < tops[i - 1] - 1) {
      throw new Error(`滚轮回底途中被向上夹回: step ${i} ${tops[i - 1]} → ${tops[i]} (all=${tops.join(",")})`);
    }
  }
  if (back.writes !== 0) throw new Error(`回底期间出现程序化写入: ${JSON.stringify(back)}`);
  if (back.dockCount !== 1 || back.dockVisible !== "false") {
    throw new Error(`回底后按钮应仍挂载但不可见: ${JSON.stringify(back)}`);
  }
  // 贴底后追加内容仍跟随(following 真的稳定为 true,不是巧合落底)。
  await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
  await mobilePage.waitForTimeout(300);
  const afterGrow = await scroll.evaluate((node) => ({
    dist: node.scrollHeight - node.scrollTop - node.clientHeight,
    following: window.__mobilePage.following,
  }));
  if (!afterGrow.following || afterGrow.dist > 2) {
    throw new Error(`回底后追加内容未跟随: ${JSON.stringify(afterGrow)}`);
  }
});
screenshotPage = page;

// ── T26 微博登录页二维码挑战判定 ────────────────────────────────────────────
// 生产事故发生在真登录 DOM:二维码已经出现,但同页普通“验证码登录/获取验证码”标签
// 被宽泛风险词误判,worker 随即发 failed,二维码在下一次 UI poll 前被清掉。这里从
// production worker 源码读取同一组正则,用真 Chromium DOM 同时锁住正常页与挑战页。
const weiboProofPage = await browser.newPage();
watchRuntimeErrors(weiboProofPage, "weibo-qr-proof");
await weiboProofPage.route("https://v2.qr.weibo.cn/**", (route) => route.fulfill({
  status: 200,
  contentType: "image/png",
  body: Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
}));
await check("T26 微博标准登录页二维码与普通验证码标签共存时不被误判挑战", async () => {
  screenshotPage = weiboProofPage;
  if (!weiboWorkerSource.includes(".replace(NORMAL_LOGIN_VERIFICATION_TEXT, '')")) {
    throw new Error("微博 worker 未在风险判断前移除精确普通登录标签");
  }
  const normal = readWeiboWorkerRegex("NORMAL_LOGIN_VERIFICATION_TEXT");
  const risk = readWeiboWorkerRegex("RISK_TEXT");
  await weiboProofPage.setContent(`
    <main>
      <button>验证码登录</button>
      <button>获取验证码</button>
      <img alt="微博登录二维码" src="https://v2.qr.weibo.cn/inf/gen?test=1">
    </main>
  `);
  const ordinary = await weiboProofPage.evaluate(({ normal, risk }) => {
    const text = (document.body.innerText ?? "").replace(
      new RegExp(normal.source, normal.flags),
      "",
    );
    return {
      hasQr: Boolean(document.querySelector('img[src*="v2.qr.weibo.cn/inf/gen"]')),
      challenged: new RegExp(risk.source, risk.flags).test(text),
    };
  }, { normal, risk });
  if (!ordinary.hasQr) throw new Error("标准微博登录 DOM 没有可识别二维码");
  if (ordinary.challenged) throw new Error("普通登录标签仍被误判为挑战");

  await weiboProofPage.setContent(`
    <main>
      <div>请输入图形验证码以完成安全验证</div>
      <img alt="微博登录二维码" src="https://v2.qr.weibo.cn/inf/gen?test=2">
    </main>
  `);
  const challenge = await weiboProofPage.evaluate(({ normal, risk }) => {
    const text = (document.body.innerText ?? "").replace(
      new RegExp(normal.source, normal.flags),
      "",
    );
    return new RegExp(risk.source, risk.flags).test(text);
  }, { normal, risk });
  if (!challenge) throw new Error("真实图形验证码挑战被错误放行");
});
await weiboProofPage.close();
screenshotPage = page;

await check("T33 当前微博账号重新扫码登录不会先解绑旧连接", async () => {
  const connectors = page.locator("#connectors-root");
  // 一级列表只有开关（OCV5-383）：账号在点进「微博」后的详情页里。
  await connectors.getByRole("button", { name: /^微博：.*打开设置$/ }).click({ timeout: 3000 });
  await connectors.getByText("我的微博").waitFor({ state: "visible", timeout: 3000 });
  // 健康账号的「重新扫码登录」收在账号行的「⋯」里（管理中心 f3ae9bad5），行面上不再有按钮。
  if (await connectors.getByRole("button", { name: "重新扫码登录" }).count() !== 0) {
    throw new Error("健康账号的重新扫码登录又出现在行面上");
  }
  await connectors.getByRole("button", { name: "账号「我的微博」的更多操作" }).click();
  await page.getByRole("menu").getByRole("menuitem", { name: "重新扫码登录" }).click();
  const confirmation = page.getByRole("dialog").filter({ hasText: "重新登录「微博」？" });
  await confirmation.getByText(/新扫码成功前会保留当前登录状态/).waitFor({ state: "visible" });
  await confirmation.getByText(/写入能力和免逐次确认/).waitFor({ state: "visible" });
  await confirmation.getByRole("button", { name: "重新扫码登录" }).click();

  const setup = page.getByRole("dialog").filter({ hasText: "重新登录微博" });
  await setup.getByText(/扫码成功前会保留当前登录/).waitFor({ state: "visible" });
  await setup.getByRole("button", { name: "同意并生成二维码" }).click();
  for (let attempt = 0; attempt < 50 && weiboRelinkHttp.starts.length === 0; attempt += 1) {
    await page.waitForTimeout(20);
  }
  if (JSON.stringify(weiboRelinkHttp.starts) !== JSON.stringify([{ acceptTerms: true, accountId: "902" }])) {
    throw new Error(`重新登录请求未精确绑定原账号:${JSON.stringify(weiboRelinkHttp.starts)}`);
  }
  if (weiboRelinkHttp.accountDeletes.length !== 0) {
    throw new Error(`重新登录前错误解绑了旧连接:${weiboRelinkHttp.accountDeletes.join(",")}`);
  }
  await setup.getByRole("button", { name: "取消" }).click();
  await setup.waitFor({ state: "hidden" });
});

// ── T28 手机微信支付导航 ───────────────────────────────────────────────────
// jsdom 能断言 href，却不能证明受信点击后的真导航，也看不到移动首屏是否偷偷请求了
// PC 二维码。两个独立 context 分别锁住 Safari 与微信 WebView 的真实浏览器分支。
const paymentHarnessUrl = "http://127.0.0.1/__openclaude_browser_payment__";
const mobilePaymentContext = await browser.newContext({
  viewport: { width: 390, height: 844 },
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5.2 Mobile/15E148 Safari/604.1",
});
const mobilePaymentPage = await mobilePaymentContext.newPage();
watchRuntimeErrors(mobilePaymentPage, "mobile-payment");
let mobileQrRequests = 0;
let mobilePaymentPaid = false;
await mobilePaymentPage.route("**/*", (route, request) => {
  if (request.url() === paymentHarnessUrl) {
    return route.fulfill({ status: 200, contentType: "text/html", body: paymentHtml });
  }
  if (request.url() === "https://pay.xunhupay.com/wechat/browser-proof") {
    mobilePaymentPaid = true;
    return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>pay</title>" });
  }
  if (request.url() === "http://127.0.0.1/api/payment/orders/browser-order-1") {
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          order_no: "browser-order-1",
          status: mobilePaymentPaid ? "paid" : "pending",
          amount_cents: "3800",
          credits: "4000",
          expires_at: "2099-01-01T00:00:00.000Z",
          paid_at: mobilePaymentPaid ? "2026-08-03T00:00:00.000Z" : null,
          created_at: "2026-08-03T00:00:00.000Z",
          provider: "hupijiao",
        },
      }),
    });
  }
  if (request.url() === "https://pay.test/mobile-should-not-load.png") {
    mobileQrRequests += 1;
    return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) });
  }
  return serveBuiltAsset(route, request);
});
await mobilePaymentPage.goto(paymentHarnessUrl);

const wechatPaymentContext = await browser.newContext({
  viewport: { width: 390, height: 844 },
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.60",
});
const wechatPaymentPage = await wechatPaymentContext.newPage();
watchRuntimeErrors(wechatPaymentPage, "wechat-payment");
let wechatExternalRequests = 0;
await wechatPaymentPage.route("**/*", (route, request) => {
  if (request.url() === paymentHarnessUrl) {
    return route.fulfill({ status: 200, contentType: "text/html", body: paymentHtml });
  }
  if (request.url().startsWith("https://pay.xunhupay.com/") || request.url().startsWith("https://pay.test/")) {
    wechatExternalRequests += 1;
    return route.fulfill({ status: 404, contentType: "text/plain", body: "unexpected payment request" });
  }
  return serveBuiltAsset(route, request);
});
await wechatPaymentPage.goto(paymentHarnessUrl);

await check("T28 iPhone 支付跳 mobile_url，微信 WebView 不误导航", async () => {
  screenshotPage = mobilePaymentPage;
  if (await mobilePaymentPage.getByRole("img", { name: "微信支付二维码" }).count()) {
    throw new Error("iPhone Safari 首屏仍挂载了 PC 二维码");
  }
  if (mobileQrRequests !== 0) {
    throw new Error(`iPhone Safari 首屏请求了 PC 二维码 ${mobileQrRequests} 次`);
  }
  await Promise.all([
    mobilePaymentPage.waitForURL("https://pay.xunhupay.com/wechat/browser-proof"),
    mobilePaymentPage.getByRole("link", { name: "前往微信支付" }).click(),
  ]);
  // 虎皮椒 return_url 会让同一 tab 重新加载站点；sessionStorage 必须跨这次 document
  // 重建恢复订单，而不是依赖离站前仍在内存里的 React state / timer。
  await mobilePaymentPage.goto(paymentHarnessUrl);
  await mobilePaymentPage.getByTestId("payment-recovery-paid").waitFor({
    state: "visible",
    timeout: 5000,
  });
  if (await mobilePaymentPage.evaluate(() => sessionStorage.getItem("openclaude_pending_order"))) {
    throw new Error("支付确认后 sessionStorage pending 订单未清理");
  }

  screenshotPage = wechatPaymentPage;
  if (await wechatPaymentPage.getByRole("img", { name: "微信支付二维码" }).count()) {
    throw new Error("微信 WebView 挂载了 PC 二维码");
  }
  if (await wechatPaymentPage.getByRole("link", { name: "前往微信支付" }).count()) {
    throw new Error("微信 WebView 暴露了手机支付链接");
  }
  if (await wechatPaymentPage.getByTestId("mobile-payment-link").count()) {
    throw new Error("微信 WebView 暴露了手机支付链接");
  }
  await wechatPaymentPage.getByTestId("wechat-copy-payment-link").waitFor({
    state: "visible",
    timeout: 3000,
  });
  await wechatPaymentPage.getByTestId("wechat-payment-browser-hint").waitFor({
    state: "visible",
    timeout: 3000,
  });
  await wechatPaymentPage.getByText("在系统浏览器打开后自动恢复本次订单").waitFor({
    state: "visible",
    timeout: 3000,
  });
  const wechatUrlBefore = wechatPaymentPage.url();
  await wechatPaymentPage.getByTestId("wechat-copy-payment-link").click();
  if (wechatPaymentPage.url() !== wechatUrlBefore) {
    throw new Error(`微信 WebView 点击复制链接后发生导航: ${wechatPaymentPage.url()}`);
  }
  if (wechatPaymentPage.url().includes("pay.xunhupay.com")) {
    throw new Error("微信 WebView 误导航到 mobile_url");
  }
  if (wechatExternalRequests !== 0) {
    throw new Error(`微信 WebView 发生了 ${wechatExternalRequests} 次外部请求`);
  }
});
await mobilePaymentContext.close();
await wechatPaymentContext.close();
screenshotPage = page;

await check("T29 自动恢复统一显示模型繁忙正在重试；重试成功保持实时可见", async () => {
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`重试证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  await waitForReplay((state) => state.sending, "重试证明轮没有进入真实发送态");
  await page.evaluate(() => window.__replayDrive.pushRetryStatus());
  // W3:统一的重试提示改为极简行内态「正在自动重试」;服务端给了实际上限时才渲染进度点与 `n/N`。
  await replayRoot.getByTestId("automatic-retry-status").getByText("正在自动重试", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  // OCV5-523: one shared retry activity, no attempt counter or error card.
  if (await replayRoot.getByText(/\d+\/10/).count()) {
    throw new Error("自动重试期间不应显示重试计数");
  }
  if (await replayRoot.getByText(replayMarkers.retryControl, { exact: true }).count()) {
    throw new Error("自动恢复控制 user 行重新显示为聊天气泡");
  }
  if (await replayRoot.getByText(replayMarkers.retryIntermediateError, { exact: true }).count()) {
    throw new Error("自动恢复中间错误重新显示为聊天气泡");
  }
  if (await replayRoot.getByLabel("生成中").count() !== 1) {
    throw new Error("真实时间线没有且仅有一行自动重试活动 UI");
  }
  if (await replayRoot.getByText(/2\/3|服务重启|连接中断|请重新发送/).count()) {
    throw new Error("自动重试活动行泄漏旧预算或第二种错误 UI");
  }
  await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
  await replayRoot.getByText(replayMarkers.retrySuccess, { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await waitForReplay((state) => !state.sending, "重试成功终帧没有结束发送态");
  if (await replayRoot.getByText(/并发会话已达上限|concurrent limit|API Error: 429/).count()) {
    throw new Error("已恢复的中间 API 错误仍渲染为终态红卡");
  }
});

await check("T46 Codex 等待用户回答保持人类等待态，不显示模型卡住或自动免单", async () => {
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`等待用户证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  await page.evaluate(() => window.__replayDrive.pushWaitingForUserStatus());
  await replayRoot.getByText("等待你确认后继续", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  if (await replayRoot.getByText(/无新数据|处理时间较长|自动免单/).count()) {
    throw new Error("等待用户状态被渲染成模型卡住或免单");
  }
  await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
  await waitForReplay((state) => !state.sending, "等待用户证明轮没有被 final 正常收尾");
});

await check("T48 引擎冷启动阶段显示准备中文案，首内容清除且终态不粘", async () => {
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`引擎启动证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  try {
    await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
    // OCV5-846 / TurnActivity: engine_starting/engine_resuming 统一使用精简温和文案「正在准备」，不暴露底层引擎术语也不误标思考中。
    await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
    if (await replayRoot.getByLabel("生成中").getByText(/思考中|无新数据|深度思考|启动引擎/).count()) {
      throw new Error("引擎启动期活动行被误标成思考中/卡住或泄漏引擎术语");
    }
    await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_resuming"));
    await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
    if (await replayRoot.getByLabel("生成中").getByText(/恢复会话|思考中|深度思考/).count()) {
      throw new Error("会话恢复期活动行被误标成思考中或泄漏恢复会话术语");
    }
  } finally {
    await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
    await waitForReplay((state) => !state.sending, "引擎启动证明轮没有被 final 正常收尾");
  }
  if (await replayRoot.getByText(/正在准备|正在启动引擎|正在恢复会话/).count()) {
    throw new Error("终态后引擎启动文案仍粘在时间线上");
  }
});

await check("T74 stale engine starting after resume shows an honest label; detached snapshot then live frame", async () => {
  // INC-20261028-STALE-ENGINE-STARTING:商业 uid 4 手机切后台 19 分钟,切回时活动行曾卡在启动态。
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`切回证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  const activity = replayRoot.getByLabel("生成中");
  try {
    await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
    await activity.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
    await page.evaluate(() => window.__replayDrive.ageTurnClock(1_163_000));
    await activity.getByText(/处理时间较长，仍在思考中/).waitFor({ state: "visible", timeout: 3000 });
    if (await activity.getByText(/正在准备|启动引擎|无新数据/).count()) {
      throw new Error("切回时启动态已过期,活动行仍显示启动文案或焦虑文案");
    }
    await page.evaluate(() => window.__replayDrive.pushDetachedSnapshot(null));
    await activity.getByText(/正在后台处理中/).waitFor({ state: "visible", timeout: 3000 });
    if (await activity.getByText(/正在准备|启动引擎/).count()) {
      throw new Error("hello detached 快照后仍显示启动文案");
    }
    await page.evaluate(() => window.__replayDrive.pushModelThinking(true));
    await activity.getByText(/深度思考中/).waitFor({ state: "visible", timeout: 3000 });
    if (await activity.getByText(/正在后台处理中|后台运行中|正在准备|启动引擎/).count()) {
      throw new Error("新帧到达后 detached / 启动文案仍粘着");
    }
    await page.evaluate(() => window.__replayDrive.pushModelThinking(false));
  } finally {
    await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
    await waitForReplay((state) => !state.sending, "切回证明轮没有被 final 正常收尾");
  }
  if (await replayRoot.getByText(/正在准备|正在启动引擎|正在后台处理中|后台运行中|深度思考中/).count()) {
    throw new Error("终态后启动/后台/思考文案仍粘在时间线上");
  }
});

await check("T70 empty thinking clears engine starting and shows deep thinking", async () => {
  // INC-20261007-ENGINE-STARTING-THINKING:Box Opus 最高档思考 ~150s 且思考正文为空,活动行不得一直挂启动态。
  const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
  if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
    throw new Error(`模型思考证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
  }
  try {
    await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
    await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
    await page.evaluate(() => window.__replayDrive.pushModelThinking(true));
    const activity = replayRoot.getByLabel("生成中");
    await activity.getByText(/深度思考中/).waitFor({ state: "visible", timeout: 3000 });
    if (await replayRoot.getByText(/正在准备|正在启动引擎/).count()) {
      throw new Error("模型已开始思考,活动行仍挂着启动文案");
    }
    if (await activity.getByText(/无新数据|执行操作/).count()) {
      throw new Error("思考态被渲染成卡住或工具动作");
    }
    await page.evaluate(() => window.__replayDrive.pushModelThinking(false));
    await page.waitForFunction(
      () => !/深度思考中|执行操作/.test(document.querySelector('[aria-label="生成中"]')?.textContent ?? ""),
      null,
      { timeout: 3000 },
    );
  } finally {
    await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
    await waitForReplay((state) => !state.sending, "模型思考证明轮没有被 final 正常收尾");
  }
  if (await replayRoot.getByText(/正在准备|正在启动引擎|深度思考中/).count()) {
    throw new Error("终态后启动/思考文案仍粘在时间线上");
  }
});

await check("T35 Composer 是唯一 Stop 入口，停止结算中原按钮禁用且不重复提交", async () => {
  await page.evaluate(() => window.__setComposerState(true, false));
  const stop = primaryComposer.getByRole("button", { name: "停止", exact: true });
  await stop.waitFor({ state: "visible", timeout: 3000 });
  if (await primaryComposer.getByRole("button", { name: /停止/ }).count() !== 1) {
    throw new Error("活动轮或消费提醒出现了多个 Stop 控件");
  }
  const before = await page.evaluate(() => window.__composerStops);
  await stop.click();
  const after = await page.evaluate(() => window.__composerStops);
  if (after !== before + 1) throw new Error(`Composer Stop 未精确提交一次:${before}→${after}`);

  await page.evaluate(() => window.__setComposerState(true, true));
  const stopping = primaryComposer.getByRole("button", { name: "正在停止", exact: true });
  await stopping.waitFor({ state: "visible", timeout: 3000 });
  if (!(await stopping.isDisabled())) throw new Error("Stop 结算中 Composer 控件仍可重复点击");
  if (await primaryComposer.getByRole("button", { name: /停止/ }).count() !== 1) {
    throw new Error("Stop 结算中仍残留第二个可操作停止入口");
  }
  await page.evaluate(() => window.__setComposerState(false, false));
});

await check("T30 视频任务中心持久排队、实时进度与跨 worker 取消终态", async () => {
  const drawer = page.getByRole("dialog", { name: "视频任务中心", exact: true });
  const job = drawer.locator("article").filter({ has: page.getByText("BROWSER_MEDIA_TASK", { exact: true }) });
  const cancelRequests = [];
  const onCancelRequest = (request) => {
    if (request.method() === "POST" &&
      request.url().endsWith("/api/media-generation/jobs/33333333-3333-4333-8333-333333333333/cancel")) {
      cancelRequests.push(request);
    }
  };
  page.on("request", onCancelRequest);
  try {
    await page.evaluate(() => window.__openMediaTask(true));
    await job.getByText("BROWSER_MEDIA_TASK", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    // 审计 M-05：与 status 同义的 phase（queued/canceled）不再重复拼在状态后面，原始 phase 只留在 title 里排障。
    await job.getByText("排队中", { exact: true }).waitFor({ state: "visible" });
    if (await job.getByText(/· queued/).count()) {
      throw new Error("任务状态行仍把协议 phase 枚举原样拼给用户");
    }
    await page.evaluate(() => window.__pushMediaJob({
      id: "33333333-3333-4333-8333-333333333333",
      requestId: "browser-media-request",
      kind: "h3_generate",
      resourceClass: "gpu-h3",
      status: "running",
      phase: "sampling",
      prompt: "BROWSER_MEDIA_TASK",
      sessionId: null,
      projectId: null,
      projectShotId: null,
      currentStep: 7,
      totalSteps: 20,
      queuePosition: null,
      resultUrl: null,
      resultSha256: null,
      resultSize: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-05T00:00:01.000Z",
    }));
    await job.getByText("7/20", { exact: true }).waitFor({ state: "visible" });
    await job.getByText("生成中 · 正在生成画面", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    // 审计 M-06：取消是不可逆操作，先弹确认层；「再想想」不发请求，「取消任务」才发且只发一次。
    // exact:true:同页 #interrupted-tool-status-root 的工具卡表头可及名含「已取消」(tools T-22 起
    // 表头可及名 = 标签 + 摘要 + 状态),子串匹配会撞成 strict mode violation。
    await job.getByRole("button", { name: "取消", exact: true }).click();
    const confirmDialog = page.getByRole("dialog", { name: "取消这个视频任务？" });
    await confirmDialog.waitFor({ state: "visible", timeout: 3000 });
    await confirmDialog.getByRole("button", { name: "再想想" }).click();
    await confirmDialog.waitFor({ state: "hidden", timeout: 3000 });
    await page.waitForTimeout(300);
    if (cancelRequests.length !== 0) throw new Error("「再想想」不该发出取消请求");

    await job.getByRole("button", { name: "取消", exact: true }).click();
    await confirmDialog.waitFor({ state: "visible", timeout: 3000 });
    const canceled = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/media-generation/jobs/33333333-3333-4333-8333-333333333333/cancel"),
      { timeout: 5000 },
    );
    await confirmDialog.getByRole("button", { name: "取消任务" }).click();
    const response = await canceled;
    if (!response.ok()) throw new Error(`取消响应失败: ${response.status()}`);
    const receipt = await response.json();
    if (receipt.job?.id !== "33333333-3333-4333-8333-333333333333" || receipt.job?.status !== "canceled") {
      throw new Error(`取消响应未确认目标任务终态: ${JSON.stringify(receipt)}`);
    }
    const request = response.request();
    if (request.postData() !== "{}") throw new Error(`取消请求体漂移: ${request.postData()}`);
    // M-05 起状态行不再拼协议 phase(原「已取消 · canceled」),只剩「已取消」。
    await job.getByText("已取消", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    if (cancelRequests.length !== 1) throw new Error(`取消请求应只发一次，实际 ${cancelRequests.length} 次`);
    if (await job.getByRole("button", { name: "取消", exact: true }).count()) {
      throw new Error("跨 worker 取消已终态后仍显示可重复取消入口");
    }
  } finally {
    page.off("request", onCancelRequest);
    const confirmation = page.getByRole("dialog", { name: "取消这个视频任务？", exact: true });
    if (await confirmation.isVisible()) {
      await confirmation.getByRole("button", { name: "再想想", exact: true }).click();
      await confirmation.waitFor({ state: "hidden", timeout: 3000 });
    }
    if (await drawer.isVisible()) {
      await drawer.getByRole("button", { name: "关闭视频任务", exact: true }).click();
      await drawer.waitFor({ state: "hidden", timeout: 3000 });
    }
  }
});

await check("T31 journal page1→WS N→page2(N)：已响应思考/工具/正文各恰好一次", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runDurableOverlap());
  if (
    result.thinkingCount !== 1 ||
    result.toolCount !== 1 ||
    result.answerCount !== 1 ||
    result.cursor !== 2 ||
    JSON.stringify(result.requests) !== JSON.stringify(["0", "1", "2", "2"])
  ) {
    throw new Error(`durable hydration 重复/丢失:${JSON.stringify(result)}`);
  }
  const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
  await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
  await thinkingHeader.click();
  await replayRoot.getByText(result.markers.thinking, { exact: false }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  const toolButton = replayRoot.getByRole("button", { name: /执行 Shell|exec_command/ }).first();
  await toolButton.waitFor({ state: "visible", timeout: 3000 });
  await toolButton.click();
  await replayRoot.getByText(result.markers.toolOutput, { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText(result.markers.answer, { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  const toolRows = replayRoot
    .locator("[data-chat-virtual-key]")
    .filter({ hasText: result.markers.toolOutput });
  if (await toolRows.count() !== 1) {
    throw new Error("durable hydration 工具卡重复渲染");
  }
  if (await replayRoot.getByText(result.markers.answer, { exact: true }).count() !== 1) {
    throw new Error("durable hydration 正文重复渲染");
  }
});

await check("T32 durable error replay：用户 Stop 不上报，历史非尾错误不触发同步循环", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runDurableErrorReplay());
  if (
    result.stopReports !== 0 ||
    result.stopSyncs !== 0 ||
    result.stopStatusCount !== 0 ||
    result.stopAlertCount !== 0 ||
    result.stopRetryCount !== 0 ||
    result.stopCancelledCopyCount !== 0 ||
    result.historicalReports !== 0 ||
    result.historicalSyncs !== 0 ||
    result.historicalDecision !== false
  ) {
    throw new Error(`durable error replay 未收敛:${JSON.stringify(result)}`);
  }
});

await check("T71 INC-20261015-LIVE-FENCE-TRIM-REPLAY: a long answer replayed after a cursor reset is shown once", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runLongAnswerFenceReplay());
  const expected = "BROWSER_FENCE_ANSWER_START ".length + (result.deltas - 2) + " BROWSER_FENCE_ANSWER_END".length;
  if (
    result.firstLength !== expected ||
    result.replayLength !== expected ||
    result.startCount !== 1 || result.endCount !== 1 ||
    result.domStartCount !== 1 || result.domEndCount !== 1
  ) {
    throw new Error(`长回答重放后正文重复:${JSON.stringify({ expected, ...result })}`);
  }
});

await check("T73 INC-20261015-COLDSTART-QUEUED-THINKING: a queued message shows the connection state until the server admits it", async () => {
  const root = page.locator("#cold-start-queue-root");
  const row = root.getByLabel("生成中");
  const noThinking = async (why) => {
    if (await root.getByText(/思考中/).count()) throw new Error(why);
  };
  try {
    await page.evaluate(() => window.__coldStartDrive.connectWithoutRelay());
    await page.evaluate(() => window.__coldStartDrive.send());
    await row.getByText("正在连接服务… · 1 条待发送", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    await noThinking("消息仍在待发送队列,活动行却显示「思考中」");
    await page.evaluate(() => window.__coldStartDrive.closeStarting());
    await row.getByText("服务启动中，就绪后自动发送 · 1 条待发送", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    await noThinking("4503 容器启动中,活动行却显示「思考中」");
    const cmid = await page.evaluate(() => window.__coldStartDrive.reconnectReady());
    await row.getByText("正在发送…", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    await noThinking("服务器尚未确认收到,活动行已显示「思考中」");
    await page.evaluate((id) => window.__coldStartDrive.admit(id), cmid);
    await row.getByText(/思考中/).waitFor({ state: "visible", timeout: 3000 });
  } finally {
    await page.evaluate(() => window.__coldStartDrive.finish());
  }
});

await check("T39 刷新跨容器代际恢复：旧高游标不再吞掉新容器实时内容", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runDurableGenerationReset());
  if (
    result.oldProcessCount !== 1 ||
    result.currentProcessCount !== 1 ||
    result.currentAnswerCount !== 1 ||
    result.cursor !== 2 ||
    JSON.stringify(result.requests) !== JSON.stringify(["0", "4"])
  ) {
    throw new Error(`跨容器 durable hydration 未恢复:${JSON.stringify(result)}`);
  }
  const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).last();
  await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
  await thinkingHeader.click();
  await replayRoot.getByText(result.markers.currentProcess, { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText(result.markers.currentAnswer, { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
});

await check("T37 新会话草稿与历史加载反馈：连续新建不增行，部分内容加载不中断可见性", async () => {
  const root = page.locator("#chat-entry-ux-root");
  await root.getByText("已有会话", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  const button = root.getByRole("button", { name: "新建会话测试" });
  await button.click();
  await button.click();
  if (await root.getByTestId("new-session-count").textContent() !== "1") {
    throw new Error("连续点击新建制造了额外侧栏占位会话");
  }
  if (await root.getByTestId("new-session-active-state").textContent() !== "blank") {
    throw new Error("新建后没有停留在唯一空白草稿态");
  }

  await root.getByText("PARTIAL_HISTORY_VISIBLE_MESSAGE", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  // OCV5-846: 已有部分真实消息时的后台同步静默合并，不在尾部闪烁假回复骨架（PartialHistorySkeleton → null）。
  if (await root.getByRole("status", { name: "正在加载会话内容" }).count() !== 0) {
    throw new Error("部分历史加载期间不应渲染「正在加载会话内容」尾部假骨架");
  }
  if (await root.getByTestId("partial-history-skeleton").count() !== 0) {
    throw new Error("部分历史加载期间不应渲染 partial-history-skeleton");
  }
});

await check("T38 社区教程真浏览器：公开阅读只读，用户投稿进入待审核且移动端不横溢", async () => {
  const root = page.locator("#community-tutorial-root");
  await root.getByText("BROWSER_COMMUNITY_TUTORIAL", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await root.getByText("BROWSER_COMMUNITY_TUTORIAL", { exact: true }).click();
  await root.getByText("BROWSER_COMMUNITY_DETAIL", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  const unsafeRender = await root.evaluate((element) => ({
    iframes: element.querySelectorAll("iframe").length,
    images: element.querySelectorAll("img").length,
    scriptRan: window.__communityTutorialScriptRan === true,
  }));
  if (unsafeRender.iframes !== 0 || unsafeRender.images !== 0 || unsafeRender.scriptRan) {
    throw new Error(`社区教程正文未保持只读:${JSON.stringify(unsafeRender)}`);
  }

  await root.getByRole("button", { name: "返回探索教程" }).click();
  await root.getByRole("button", { name: "手写教程" }).click();
  await root.getByLabel("标题").fill("BROWSER_SUBMITTED_TITLE");
  await root.getByLabel("摘要").fill("这是一份覆盖真实投稿流程和审核状态的完整摘要。");
  await root.getByLabel("分类").click();
  await page.locator('[role="option"][data-value="research"]').click();
  await root.getByLabel("教程正文").fill(
    "# BROWSER_SUBMITTED_BODY\n\n这是足够长的正文，用于验证所有登录用户都可以提交社区教程并进入管理员审核。",
  );
  await root.getByRole("button", { name: "提交审核" }).click();
  await root.getByText("BROWSER_SUBMITTED_TITLE", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await root.getByText("待审核", { exact: true }).waitFor({ state: "visible", timeout: 3000 });

  const submission = communityTutorialHttp.submissions.at(-1);
  if (
    submission?.title !== "BROWSER_SUBMITTED_TITLE" ||
    submission?.category !== "research" ||
    !submission?.bodyMarkdown?.includes("BROWSER_SUBMITTED_BODY")
  ) {
    throw new Error(`社区教程投稿 payload 错误:${JSON.stringify(submission)}`);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  const overflows = await root.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
  if (overflows) throw new Error("社区教程在 390px 视口发生横向溢出");
  if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
});

await check("T40 390px 失败轮只有一个保留原任务上下文的继续出口", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  const root = page.locator("#error-ux-root");
  await root.getByText("你是什么模型", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  const text = await root.textContent() ?? "";
  if (text.includes("发送失败")) throw new Error("用户行仍重复展示发送失败");
  if (text.includes("GPT")) throw new Error("供应商路由名仍暴露给用户");
  if (await root.getByRole("button", { name: "继续", exact: true }).count() !== 1) {
    throw new Error("失败轮没有收敛为唯一继续入口");
  }
  if (await root.getByRole("button", { name: /^(重试|重新尝试|重新发送)$/ }).count() !== 0) {
    throw new Error("失败轮仍提供原任务重发入口");
  }
  // W3:原始错误码只在收起的「技术详情」里,默认视图不出现码和请求 ID。
  const alert = root.getByRole("alert");
  if (await alert.getAttribute("data-notice-tone") !== "attention") {
    throw new Error(`预期错误没有使用 attention 语气的提示:${await alert.getAttribute("data-notice-tone")}`);
  }
  if (await alert.getByTestId("error-tech-details").isVisible()) {
    throw new Error("技术详情默认应收起");
  }
  if (/codex_route_unavailable|请求 ID/.test(await alert.innerText())) {
    throw new Error("默认视图泄漏错误码或请求 ID");
  }
  const overflows = await root.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
  if (overflows) throw new Error("错误轮在 390px 视口发生横向溢出");

  await root.getByRole("button", { name: "继续", exact: true }).click();
  const continuations = await page.evaluate(() => window.__errorUxContinuations);
  if (continuations.length !== 1 || continuations[0].sourceId !== "browser-error-ux-user" ||
      continuations[0].displayText !== "继续" || continuations[0].text === "你是什么模型" ||
      !continuations[0].text.includes("你是什么模型") ||
      !continuations[0].text.includes("不要重新执行已经完成的步骤")) {
    throw new Error(`继续没有精确保留原任务上下文:${JSON.stringify(continuations)}`);
  }
  if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
});

await check("T41 Codex 密度 token：Composer/ToolCard/Sidebar 在 1440 与 390 明暗主题成立", async () => {
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await assertCodexDensityTheme(page, "light", { mobile: false });
    const asideWidth = await page.locator("#codex-density-root aside").evaluate((el) => el.getBoundingClientRect().width);
    if (Math.abs(asideWidth - 268) > 1) {
      throw new Error(`1440 下侧栏宽度应为 268px,实际 ${asideWidth}`);
    }
    await assertCodexDensityTheme(page, "dark", { mobile: false });

    await page.setViewportSize({ width: 390, height: 844 });
    // OCV5-998 / OCV5-1040：视口 <768px 时「我的工作台」分组默认折叠以省出移动会话空间，随后展开核验专家/技能/插件入口。
    await assertMobileNavSectionsCollapsed(page);
    await assertCodexDensityTheme(page, "light", { mobile: true });
    await assertCodexDensityTheme(page, "dark", { mobile: true });
    const composerOverflow = await page.locator("#root").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    if (composerOverflow) throw new Error("Composer 在 390px 发生横向溢出");
  } finally {
    if (await page.getByRole("menu").isVisible().catch(() => false)) {
      await page.keyboard.press("Escape").catch(() => {});
      await page.getByRole("menu").waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
    }
    await page.evaluate(() => {
      localStorage.removeItem("oc_v5_sidebar_nav_sections_mobile_v1");
      localStorage.removeItem("oc_v5_sidebar_nav_sections_v1");
      localStorage.removeItem("oc_v5_sidebar_more_tools_collapsed_v2");
      localStorage.removeItem("oc_v5_sidebar_more_tools_collapsed_mobile_v2");
      document.documentElement.classList.remove("dark");
    });
    if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
  }
});

await check("T42 设置壳 390 单列可切各分区（含内嵌记忆）、1440 竖导航 228px、默认关闭不盖 harness", async () => {
  const emptyUsage = {
    summary: {
      input_tokens: "0",
      output_tokens: "0",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      requests_total: "0",
      billed_credits: "0",
      debited_credits: "0",
    },
    legacy_unattributed: {
      requests: "0",
      input_tokens: "0",
      output_tokens: "0",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      billed_credits: "0",
    },
    savings: {
      savings_credits: null,
      savings_is_estimate: false,
      savings_unavailable: true,
      savings_rows_skipped: 0,
    },
    cache: { hit_rate: null },
    sessions: { rows: [], limit: 20, offset: 0, has_more: false },
    ledger: { rows: [
      { id: "3", delta: "4000", balance_after: "4000", reason: "subscription",
        ref_type: "subscription", ref_id: "order-lite", memo: "grant lite 4000", created_at: "2026-10-29T01:41:49Z" },
      { id: "2", delta: "-300", balance_after: "0", reason: "subscription_expire",
        ref_type: "subscription", ref_id: "order-lite", memo: "expire 300 on lite renew/rollover", created_at: "2026-10-29T01:41:49Z" },
      { id: "1", delta: "300", balance_after: "300", reason: "subscription",
        ref_type: "subscription", ref_id: null, memo: "free subscription bootstrap", created_at: "2026-10-29T01:36:44Z" },
    ], next_before: null },
    cutoff_started_at: null,
  };
  const emptyReport = {
    window: "30d",
    summary: {
      requests: "0",
      input_tokens: "0",
      output_tokens: "0",
      cache_read_tokens: "0",
      cache_write_tokens: "0",
      credits: "0",
    },
    trend: [],
    models: [],
    ledger: { trend: [], by_reason: [] },
  };
  await page.route("**/api/public/models", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ models: [] }),
    }),
  );
  await page.route("**/api/subscription/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          subscription: {
            plan_code: "free",
            plan_name: "Free",
            status: "active",
            period_start: "2026-08-01T00:00:00.000Z",
            period_end: "2026-09-01T00:00:00.000Z",
            period_credits: "0",
            monthly_credits: "0",
            price_cents: "0",
            tier: 0,
            paid: false,
          },
          balance: { wallet: "0", period: "0", total: "0" },
        },
      }),
    }),
  );
  // OCV5-96(selfhost 435c29adc):用量页 best-effort 拉 listSessions 补会话标题;
  // 失败静默,但 harness 对未登记请求 404 会计入运行时错误,这里登记空列表。
  await page.route("**/api/sessions/list**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ sessions: [] }),
    }),
  );
  await page.route("**/api/desktop/**", (route, request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/desktop/releases/latest") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "0.5.0",
          configured: false,
          releasePageUrl: "https://github.com/dream-star-end/smart-assistant/releases/latest",
          publishedAt: null,
          notes: "",
          platforms: {
            "win32-x64": { url: null, fileName: "Clarvy-Setup-0.5.0-x64.exe", sha256: null, size: null, signed: false },
            "darwin-arm64": { url: null, fileName: "Clarvy-0.5.0-arm64.dmg", sha256: null, size: null, signed: false },
            "darwin-x64": { url: null, fileName: "Clarvy-0.5.0-x64.dmg", sha256: null, size: null, signed: false },
          },
        }),
      });
    }
    if (pathname === "/api/desktop/devices") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          local_mode_available: false,
          kill_switch: false,
          active_routing_mode: "cloud",
          devices: [],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });
  await page.route("**/api/me/**", (route, request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/me/preferences")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ prefs: {} }),
      });
    }
    if (pathname.startsWith("/api/me/usage/report")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(emptyReport),
      });
    }
    if (pathname.startsWith("/api/me/usage")) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(emptyUsage),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: "{}",
    });
  });

  const probe = page.locator("#settings-shell-root");
  if (await page.getByRole("dialog", { name: "设置" }).count() !== 0) {
    throw new Error("设置壳探针默认就把 Dialog 打开了，会盖住其余 harness");
  }

  // 390 移动端采用原生全屏分组首页 + 二级钻入（无 tablist，不展示快捷键），覆盖账户/用量与计费/通用/记忆(内嵌)/反馈/关于。
  const MOBILE_SECTIONS = [
    ["account", "账户", "积分余额"],
    ["usage", "用量与计费", "会话用量明细"],
    ["preferences", "通用", "外观"],
    ["memory", "记忆", "还没有长期记忆"],
    ["feedback", "反馈", "反馈内容"],
    ["about", "关于", "Clarvy · 让复杂，从简。"],
  ];

  async function assertNoOverflow(dialog, label) {
    const overflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    if (overflow) throw new Error(`设置壳在 ${label} 发生横向溢出`);
  }

  async function assertTheme(theme, viewport) {
    await page.evaluate((next) => {
      document.documentElement.classList.toggle("dark", next === "dark");
    }, theme);

    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.waitFor({ state: "visible", timeout: 6000 });
    await assertNoOverflow(dialog, `${viewport} ${theme}`);

    if (viewport === "390") {
      if ((await dialog.getByRole("tablist").count()) !== 0) {
        throw new Error(`390 移动端不应渲染 tablist(${theme})`);
      }
      await dialog.getByTestId("settings-mobile-home").waitFor({ state: "visible", timeout: 3000 });
      if ((await dialog.getByRole("button", { name: /快捷键/ }).count()) !== 0) {
        throw new Error(`390 移动端首页不应展示快捷键入口(${theme})`);
      }
    } else {
      const tablist = dialog.getByRole("tablist", { name: "设置分区" });
      const orientation = await tablist.getAttribute("aria-orientation");
      if (orientation !== "vertical") {
        throw new Error(`1440 没有竖导航(${theme}): ${orientation}`);
      }
      const width = await tablist.evaluate(
        (el) => (el.closest(".border-r") ?? el).getBoundingClientRect().width,
      );
      if (Math.abs(width - 228) > 1) {
        throw new Error(`1440 竖导航应为 228px,实际 ${width}(${theme})`);
      }
      if ((await dialog.getByTestId("settings-account-card").count()) !== 1 ||
          (await dialog.getByRole("searchbox", { name: "搜索" }).count()) !== 1 ||
          (await dialog.getByRole("tab", { name: "记忆", exact: true }).count()) !== 1) {
        throw new Error(`1440 设置左导缺少账号卡、搜索框或内嵌「记忆」分区(${theme})`);
      }
    }
  }

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await probe.getByRole("button", { name: "打开设置壳" }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await dialog.waitFor({ state: "visible", timeout: 6000 });
    // SettingsShellProbe 传入 initialSection="about"，390 移动端直达二级详情页，点击「返回设置」回到原生分组首页。
    await dialog.getByTestId("settings-mobile-detail-title").waitFor({ state: "visible", timeout: 3000 });
    await dialog.getByRole("button", { name: "返回设置" }).click();
    await assertTheme("light", "390");
    for (const [id, title, marker] of MOBILE_SECTIONS) {
      await dialog.locator(`[data-mobile-section="${id}"]`).click();
      const detailTitle = dialog.getByTestId("settings-mobile-detail-title");
      await detailTitle.waitFor({ state: "visible", timeout: 3000 });
      if (((await detailTitle.textContent()) ?? "").trim() !== title) {
        throw new Error(`390 钻入「${id}」后标题不匹配: ${await detailTitle.textContent()}`);
      }
      await dialog.getByText(marker, { exact: true }).waitFor({ state: "visible", timeout: 5000 });
      if (id === "account") {
        await dialog.getByTestId("account-quota-card").waitFor({ state: "visible", timeout: 3000 });
        await dialog.getByText("订单生效，旧额度结清", { exact: false }).waitFor({ state: "visible" });
        const ledger = await dialog.getByRole("list").filter({ hasText: "旧额度结清" }).innerText();
        if (!ledger.includes("订阅额度到账") || !ledger.includes("新周期额度另行到账") || /订阅扣费|expire 300/.test(ledger)) {
          throw new Error(`订单替换免费额度仍误报到期/扣费: ${ledger}`);
        }
      }
      if (id === "preferences") {
        await dialog.getByTestId("theme-selector-grid").waitFor({ state: "visible", timeout: 3000 });
      }
      if (id === "memory") {
        await dialog.getByTestId("memory-workspace").waitFor({ state: "visible", timeout: 3000 });
      }
      await assertNoOverflow(dialog, `390 分区 ${title}`);
      await dialog.getByRole("button", { name: "返回设置" }).click();
      await dialog.getByTestId("settings-mobile-home").waitFor({ state: "visible", timeout: 3000 });
    }
    await assertTheme("dark", "390");

    await page.setViewportSize({ width: 1440, height: 900 });
    await assertTheme("light", "1440");
    await assertTheme("dark", "1440");

    await dialog.getByRole("button", { name: "关闭" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 3000 });
  } finally {
    const openDialog = page.getByRole("dialog", { name: "设置" });
    if (await openDialog.isVisible().catch(() => false)) {
      await openDialog.getByRole("button", { name: "关闭" }).click().catch(() => {});
      await openDialog.waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
    }
    if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          document.documentElement.classList.remove("dark");
          requestAnimationFrame(() => resolve(undefined));
        }),
    );
  }
});

await check("T44 当前会话 unread=false 回执前的流式刷新只发送一次 mark-read", async () => {
  await page.getByTestId("unread-request-probe").waitFor({ state: "visible", timeout: 3000 });
  await page.waitForTimeout(50);
  for (let i = 0; i < 30; i += 1) {
    await page.evaluate(() => window.__rerenderUnreadProbe());
    await page.waitForTimeout(0);
  }
  await page.waitForTimeout(50);
  if (unreadMarkReadRequests !== 0) {
    throw new Error(`running 期间流式刷新不应 mark-read，实际 ${unreadMarkReadRequests}`);
  }
  await page.evaluate(() => window.__completeUnreadProbe());
  for (let i = 0; i < 40 && unreadMarkReadRequests === 0; i += 1) {
    await page.waitForTimeout(50);
  }
  if (unreadMarkReadRequests !== 1) {
    throw new Error(`当前会话终态后应只发一次 mark-read，实际 ${unreadMarkReadRequests}`);
  }
  for (let i = 0; i < 30; i += 1) {
    await page.evaluate(() => window.__rerenderUnreadProbe());
    await page.waitForTimeout(0);
  }
  await page.waitForTimeout(100);
  if (unreadMarkReadRequests !== 1) {
    throw new Error(`30 次流式刷新形成 mark-read 请求风暴:${unreadMarkReadRequests}`);
  }
});

// 主 harness 仍在:预览用例没有把它换成空页面(否则后续缺席断言全部恒真)。
await check("T47 编程助手官方教程路由不再回落到故障 Ark 模型", async () => {
  const probe = page.getByTestId("coding-assistant-route-probe");
  await probe.waitFor({ state: "visible", timeout: 3000 });
  const text = await probe.textContent();
  if (text !== "CODING_ASSISTANT_ROUTE:glm-5.3-zai") {
    throw new Error(`编程助手官方教程路由错误:${text}`);
  }
});

await check("T45 中断 turn 刷新后仍显示 requestId/积分，空窗给出过程占位", async () => {
  const root = page.locator("#stopped-turn-root");
  await root.getByRole("status", { name: "已停止生成" }).first().waitFor({ state: "visible", timeout: 3000 });
  await root.getByText("已经写出的部分回答，包含结论草稿。", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  // OCV5-359:有动作条的回答,requestId/积分默认不常显 —— 桌面 hover 时在行尾淡显,
  // 且常驻「更多操作」菜单底部明细。两条路径都要真能拿到。
  const stoppedRow = root.getByTestId("assistant-row").filter({ hasText: "已经写出的部分回答" });
  const stoppedReq = stoppedRow.getByRole("button", { name: "复制请求ID req-stopped-turn-display" });
  await stoppedRow.hover();
  await stoppedReq.waitFor({ state: "visible", timeout: 3000 });
  await page.waitForFunction(
    (el) => el instanceof HTMLElement && getComputedStyle(el.closest("[data-testid=assistant-meta]").parentElement).opacity === "1",
    await stoppedReq.elementHandle(),
    { timeout: 3000 },
  );
  await root.getByLabel("消耗 4096 积分").first().waitFor({ state: "visible", timeout: 3000 });
  await stoppedRow.getByRole("button", { name: "更多操作" }).click();
  const stoppedMenu = page.getByRole("menu");
  await stoppedMenu.getByRole("menuitem", { name: "复制请求ID req-stopped-turn-display" }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await stoppedMenu.getByLabel("消耗 4096 积分").waitFor({ state: "visible", timeout: 3000 });
  await waitForAnimationsSettled(stoppedMenu);
  await page.keyboard.press("Escape");
  await stoppedMenu.waitFor({ state: "hidden", timeout: 3000 });
  await root.getByRole("button", { name: /思考|已思考/ }).first().waitFor({ state: "visible", timeout: 3000 });
  // OCV5-846: records_unpublished 空窗静默补齐，不再叠显「过程记录整理中…」状态条，仍保留 requestId 与积分。
  if ((await root.getByRole("status", { name: "过程记录整理中" }).count()) !== 0) {
    throw new Error("records_unpublished 空窗不应叠显「过程记录整理中」状态条");
  }
  await root.getByRole("button", { name: "复制请求ID req-unpublished-window" }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await root.getByLabel("消耗 256 积分").waitFor({ state: "visible", timeout: 3000 });
  if ((await root.getByText("过程记录正在整理，稍后会自动补齐思考与工具卡片。").count()) !== 0) {
    throw new Error("过程占位不应作为 assistant 正文气泡");
  }
  if (await root.getByRole("alert").count() !== 0) {
    throw new Error("中断 turn 不应渲染红卡");
  }
  if ((await root.getByRole("button", { name: /重试|重新尝试/ }).count()) !== 0) {
    throw new Error("中断 turn 不应显示重试");
  }
});

await check("T59 Phase-A unpublished 后交错 live assistant 段仍保持 thinking/正文1/tool/正文2", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runPhaseAInterleavedAssistantReset());
  const expected = [
    "m-browser-phase-a-interleave",
    "browser-phase-a-thinking",
    "browser-phase-a-a1",
    "browser-phase-a-tool",
    "browser-phase-a-a2",
  ];
  if (JSON.stringify(result.ids) !== JSON.stringify(expected)) {
    throw new Error(`Phase-A interleaved reset 顺序坍塌:${JSON.stringify(result)}`);
  }
  if (result.sending) throw new Error("Phase-A 完成后仍在发送");
  if (!result.unpublished || result.fallbackText) {
    throw new Error(`Phase-A interleaved reset fallback 未隐藏或仍有正文:${JSON.stringify(result)}`);
  }
  if (result.a1Text !== "BROWSER_PHASE_A_INTERLEAVE_A1" || result.a2Text !== "BROWSER_PHASE_A_INTERLEAVE_A2") {
    throw new Error(`Phase-A interleaved reset 丢正文段:${JSON.stringify(result)}`);
  }
  await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_A1", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_A2", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  if ((await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_FALLBACK", { exact: true }).count()) !== 0) {
    throw new Error("Phase-A interleaved reset 渲染了 fallback 整块正文");
  }
});

await check("T62 Phase-A fallback 与最后一段 live 正文同 id 时最后一段正文不闪没", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runPhaseALastSegmentIdCollision());
  if (result.sending) throw new Error("Phase-A 完成后仍在发送");
  const texts = result.visibleAssistant.map((row) => row.text);
  if (JSON.stringify(texts) !== JSON.stringify(["BROWSER_PHASE_A_COLLIDE_A1", "BROWSER_PHASE_A_COLLIDE_FINAL"])) {
    throw new Error(`Phase-A 同 id fallback 吞掉最后一段正文:${JSON.stringify(result)}`);
  }
  if (result.unpublishedRowHidden || result.unpublishedRowText !== "BROWSER_PHASE_A_COLLIDE_FINAL") {
    throw new Error(`unpublished 行应承载最后一段正文而非隐藏:${JSON.stringify(result)}`);
  }
  await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_A1", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_FINAL", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  if ((await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_A1BROWSER_PHASE_A_COLLIDE_FINAL", { exact: true }).count()) !== 0) {
    throw new Error("渲染了 fallback 拼接整块正文");
  }
});

await check("T64 Phase-B 同 id deferred 空壳到达时最后一段正文不再次闪没", async () => {
  const deferred = await page.evaluate(() =>
    window.__replayDrive.runPhaseBDeferredLastSegmentIdCollision("deferred"));
  if (deferred.sending) throw new Error("Phase-B 终态后仍在发送");
  const texts = deferred.visibleAssistant.map((row) => row.text);
  if (JSON.stringify(texts) !== JSON.stringify(["BROWSER_PB_DEFER_A1", "BROWSER_PB_DEFER_FINAL"])) {
    throw new Error(`Phase-B deferred 空壳吞掉最后一段正文:${JSON.stringify(deferred)}`);
  }
  if (deferred.lastSegmentDeferred) {
    throw new Error(`最后一段仍以 deferred locator 形态渲染(占位卡无正文):${JSON.stringify(deferred)}`);
  }
  await replayRoot.getByText("BROWSER_PB_DEFER_FINAL", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  if ((await replayRoot.getByText("正在读取真实 Agent 记录…", { exact: true }).count()) !== 0) {
    throw new Error("最后一段槽位渲染了 deferred 占位卡而不是已流式正文");
  }
  if ((await replayRoot.getByText("BROWSER_PB_DEFER_A1BROWSER_PB_DEFER_FINAL", { exact: true }).count()) !== 0) {
    throw new Error("渲染了 fallback 拼接整块正文");
  }
  const exact = await page.evaluate(() =>
    window.__replayDrive.runPhaseBDeferredLastSegmentIdCollision("exact"));
  if (exact.lastSegmentText !== "BROWSER_PB_DEFER_FINAL_EXACT" || !exact.helperFieldGone) {
    throw new Error(`真实 record 到达后未整体替换/辅助字段未消失:${JSON.stringify(exact)}`);
  }
  await replayRoot.getByText("BROWSER_PB_DEFER_FINAL_EXACT", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
});

await check("T49 Phase-A unpublished 后空 live-units reset 仍保留思考/工具/计划", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runPhaseAEmptyUnitsReset());
  if (JSON.stringify(result.roles) !== JSON.stringify(["user", "thinking", "tool", "plan", "assistant"])) {
    throw new Error(`Phase-A empty units reset 丢过程行:${JSON.stringify(result)}`);
  }
  if (result.sending) throw new Error("Phase-A 完成后仍在发送");
  if (!result.unpublished || result.thinkingId !== "browser-phase-a-thinking"
    || result.toolId !== "browser-phase-a-tool" || result.planId !== "browser-phase-a-plan") {
    throw new Error(`Phase-A empty units reset 缺行:${JSON.stringify(result)}`);
  }
  const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
  await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
  await thinkingHeader.click();
  await replayRoot.getByText("BROWSER_PHASE_A_RESET_THINKING", { exact: false }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText("BROWSER_PHASE_A_RESET_ANSWER", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
});

await check("T55 Phase-B deferred agent-group 后空 live-units reset 仍保留委派过程行", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runPhaseBDeferredAgentGroupReset());
  if (!result.liveAgentGroupId || result.liveAgentGroupId !== "browser-phase-b-live-ag") {
    throw new Error(`Phase-B empty units reset 丢 live agent-group:${JSON.stringify(result)}`);
  }
  if (!result.deferredAgentGroupId || result.payloadBytes !== 1572864) {
    throw new Error(`Phase-B empty units reset 缺 deferred stub:${JSON.stringify(result)}`);
  }
  if (result.liveThinkingKept) {
    throw new Error(`Phase-B exact thinking 未替换 live thinking:${JSON.stringify(result)}`);
  }
  if (result.tapeThinkingId !== "browser-phase-b-tape-thinking") {
    throw new Error(`Phase-B empty units reset 缺 tape thinking:${JSON.stringify(result)}`);
  }
  if (result.sending) throw new Error("Phase-B 完成后仍在发送");
  if (result.unpublished) throw new Error("Phase-B 精确 assistant 不应是 unpublished 降级");
  await replayRoot.getByText("BROWSER_PHASE_B_LIVE_AG", { exact: false }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  await replayRoot.getByText("BROWSER_PHASE_B_RESET_ANSWER", { exact: true }).waitFor({
    state: "visible",
    timeout: 3000,
  });
  const proofDir = process.env.OC_PHASE_B_PROOF_DIR;
  if (proofDir) {
    await replayRoot.screenshot({ path: join(proofDir, "t55-phase-b-replay.png") });
    await page.screenshot({ path: join(proofDir, "t55-phase-b-full.png"), fullPage: true });
  }
});

await check("T56 同 owner 两段 thinking 被 tool 隔开不合并", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runShadowTwoThinkingExact());
  if (result.merged) {
    throw new Error(`T56 两段 thinking 被合并:${JSON.stringify(result)}`);
  }
  if (result.thinkingKeys.length !== 2 || result.thinkingKeys[0] === result.thinkingKeys[1]) {
    throw new Error(`T56 processKey 未逐段区分:${JSON.stringify(result)}`);
  }
  if (!result.thinkingKeys.includes("seg:10:recA") || !result.thinkingKeys.includes("seg:40:recB")) {
    throw new Error(`T56 exact 未分别命中:${JSON.stringify(result)}`);
  }
});

await check("T57 permission 在 live-units shadow 投影中保留", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runShadowPermissionReset());
  if (result.shadowEntry !== "live-units") {
    throw new Error(`T57 未命中 live-units 入口:${JSON.stringify(result)}`);
  }
  if (!result.permissionKeptProjected || result.projectedLifecycle !== "live_open") {
    throw new Error(`T57 投影器丢掉 permission 或未进 live_open 槽:${JSON.stringify(result)}`);
  }
  if (!result.shadowNewKeep) {
    throw new Error(`T57 shadow diff 记录投影器丢弃 permission:${JSON.stringify(result)}`);
  }
  // INC-20260903-PENDING-PERMISSION-LOST:旧 owner-reset 路径也必须保留未决 permission。
  if (!result.permissionKeptOld) {
    throw new Error(`T57 旧 reset 路径丢掉未决 permission:${JSON.stringify(result)}`);
  }
});

await check("T58 双槽/乱序 epoch/四入口 shadow 采样", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runShadowDualSlotAndEpoch());
  if (result.dualSlotLive !== 6 || result.dualSlotStubs !== 6) {
    throw new Error(`T58 1MiB×6 双槽失败:${JSON.stringify(result)}`);
  }
  if (result.outOfOrderText !== "AB") {
    throw new Error(`T58 乱序 epoch 回滚正文:${JSON.stringify(result)}`);
  }
  if (result.exactAfterRange !== 1) {
    throw new Error(`T58 Range exact 未收敛:${JSON.stringify(result)}`);
  }
  const needed = ["full", "incremental", "live-units", "durable-frames"];
  const missing = needed.filter((entry) => !result.entriesSampled.includes(entry));
  if (missing.length > 0) {
    throw new Error(`T58 缺入口采样 ${missing.join(",")}:${JSON.stringify(result)}`);
  }
});

await check("T50 persist 后用户气泡只显示原文，不含论文任务系统提示", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runPaperHintUserBubble());
  if (result.text !== "CRISPR 论文") {
    throw new Error(`用户行 text 不是原文:${JSON.stringify(result)}`);
  }
  if (!result.modelText || !result.modelText.includes("【OpenClaude 论文任务系统提示】")) {
    throw new Error(`_modelText 未保留论文提示:${JSON.stringify(result)}`);
  }
  await replayRoot.getByText("CRISPR 论文", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
  const leaked = await replayRoot.getByText("【OpenClaude 论文任务系统提示】").count();
  if (leaked !== 0) {
    throw new Error(`用户气泡泄漏了论文系统提示 count=${leaked}`);
  }
});

await check("T51 Weibo 错误码提示重新扫码且图文失败建议纯文字", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runWeiboErrorGuidance());
  if (!result.actionFailed.includes("重新扫码")) {
    throw new Error(`WEIBO_ACTION_FAILED 未提示重新扫码:${JSON.stringify(result)}`);
  }
  if (!result.loginExpired.includes("重新扫码")) {
    throw new Error(`LOGIN_EXPIRED_ACCOUNT 未提示重新扫码:${JSON.stringify(result)}`);
  }
  if (!result.mediaUpload.includes("纯文字")) {
    throw new Error(`WEIBO_WRITE_MEDIA_UPLOAD 未建议纯文字:${JSON.stringify(result)}`);
  }
});

await check("T67 过程卡越过所属 user 的坏序经 merge/restore 自愈且 MessageList 红绿对照", async () => {
  await page.evaluate(() => window.__mountProcessCardOwnerProbe());
  const result = await page.evaluate(() => window.__processCardOwner);
  if (JSON.stringify(result.sortIds) !== JSON.stringify(["g", "q", "u", "a"])) {
    throw new Error(`T67 毒序对照丢失(stableSortByTs 应变坏):${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.repairedIds) !== JSON.stringify(["u", "g", "a", "q"])) {
    throw new Error(`T67 repair 未把过程卡移到所属 user 之后:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.mergeIds) !== JSON.stringify(["u", "g", "a", "q"])) {
    throw new Error(`T67 mergeFullServerWins 未自愈:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.incrementalIds) !== JSON.stringify(["u", "g", "a", "q"])) {
    throw new Error(`T67 applyServerIncremental 未自愈:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.cachedIds) !== JSON.stringify(["g", "q"])) {
    throw new Error(`T67 未覆盖 toStored 剥离 timeline user 的原点:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.cacheReloadIds) !== JSON.stringify(["u", "g", "a", "q"])) {
    throw new Error(`T67 正确内存经缓存、重载、full merge 后越过 owner:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.recoverIds) !== JSON.stringify([
    "u-first",
    "m-recover-3hev56n0kpyl1",
    "g-recover",
    "a-recover",
  ])) {
    throw new Error(`T67 m-recover owner 贴到了别的 user:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.missingOwnerIds) !== JSON.stringify(["g-archived", "u2", "a2"])) {
    throw new Error(`T67 missing owner 被猜到别轮:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.serverTapeIds) !== JSON.stringify(["g-server", "u1", "think1", "a1"])) {
    throw new Error(`T67 server tape 相对顺序被改写:${JSON.stringify(result)}`);
  }
  if (JSON.stringify(result.nextUserBoundIds) !== JSON.stringify(["u1", "g1", "a1", "u2"])) {
    throw new Error(`T67 下一 user 上界未生效:${JSON.stringify(result)}`);
  }
  if (!result.cleanUnchanged || !result.idempotent) {
    throw new Error(`T67 正确序被改写或 merge 不幂等:${JSON.stringify(result)}`);
  }
  const poisonKeys = await page.evaluate(() =>
    [...document.querySelectorAll("#process-card-owner-poison [data-chat-virtual-key]")]
      .map((node) => node.getAttribute("data-chat-virtual-key")));
  const repairedKeys = await page.evaluate(() =>
    [...document.querySelectorAll("#process-card-owner-repaired [data-chat-virtual-key]")]
      .map((node) => node.getAttribute("data-chat-virtual-key")));
  const poisonUser = poisonKeys.indexOf("u");
  const poisonGroup = poisonKeys.indexOf("g");
  if (poisonUser < 0 || poisonGroup < 0 || poisonGroup >= poisonUser) {
    throw new Error(`T67 毒序 MessageList 未把子任务渲在 user 前:${JSON.stringify(poisonKeys)}`);
  }
  const repairedUser = repairedKeys.indexOf("u");
  const repairedGroup = repairedKeys.indexOf("g");
  if (repairedUser < 0 || repairedGroup < 0 || repairedGroup <= repairedUser) {
    throw new Error(`T67 修复序 MessageList 用户气泡未在子任务前:${JSON.stringify(repairedKeys)}`);
  }
  await page.getByText("BROWSER_CARD_OWNER_USER", { exact: true }).first().waitFor({
    state: "visible",
    timeout: 3000,
  });
});


await check("T69 贴底补更早过程步骤时已渲染锚点不位移，离底保持锚点，上滑后不恢复跟随", async () => {
  const liveUrl = "http://127.0.0.1/__openclaude_live_units_viewport__";
  const livePage = await browser.newPage();
  watchRuntimeErrors(livePage, "live-units");
  const previousShot = screenshotPage;
  screenshotPage = livePage;
  try {
    await livePage.route("**/*", serveBuiltAsset);
    await livePage.route(liveUrl, (route) => route.fulfill({
      status: 200,
      contentType: "text/html",
      body: liveUnitsHtml,
    }));
    await livePage.goto(liveUrl);
    try {
      await livePage.waitForFunction(() => (
        window.__liveUnits.follow.started
        && window.__liveUnits.away.started
        && window.__liveUnits.gesture.started
      ), null, { timeout: 4000 });
    } catch (err) {
      const diag = await livePage.evaluate(() => ({
        hasApi: typeof window.__liveUnits,
        started: window.__liveUnits
          ? Object.fromEntries(Object.entries(window.__liveUnits).map(([k, v]) => [k, Boolean(v?.started)]))
          : null,
        roots: document.querySelectorAll("[data-testid^=\"live-units\"]").length,
        olderMarkers: Object.fromEntries(["follow", "away", "gesture"].map((mode) => [
          mode, document.querySelectorAll(`[data-testid="live-units-${mode}"] [data-find-member="older-${mode}"]`).length,
        ])),
        text: (document.body?.innerText || "").slice(0, 400),
      }));
      throw new Error(`${err.message} diag=${JSON.stringify(diag)}`);
    }

    const initialAnchorText = "已渲染锚点正文\n第二行仍在视口里\n".repeat(6);
    await livePage.waitForFunction((expected) => ["follow", "away", "gesture"].every((mode) => {
      const anchor = document.querySelector(`[data-testid="live-units-${mode}"] [data-find-member="jump-anchor-${mode}"]`);
      const paragraph = anchor?.querySelector("p");
      return paragraph?.textContent === expected.trim();
    }), initialAnchorText, { timeout: 5000 });
    await livePage.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });

    async function geometry(mode) {
      return livePage.evaluate((which) => {
        const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
        const anchor = scroller?.querySelector(`[data-find-member="jump-anchor-${which}"]`);
        if (!(scroller instanceof HTMLElement) || !(anchor instanceof HTMLElement)) {
          return { missing: true, mode: which };
        }
        const top = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        return {
          missing: false,
          top,
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
          distance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
          following: window.__liveUnits[which].following(),
          button: [...scroller.querySelectorAll("button")].some((button) => button.textContent?.includes("加载更早的处理步骤")),
        };
      }, mode);
    }
    async function frames() {
      await livePage.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
      }));
    }
    async function growThenPrepend(mode) {
      const beforeHeight = (await geometry(mode)).scrollHeight;
      await livePage.evaluate((which) => window.__liveUnits[which].grow(), mode);
      try {
        await livePage.waitForFunction(({ which, prev }) => {
          const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
          return scroller instanceof HTMLElement && scroller.scrollHeight > prev + 8;
        }, { which: mode, prev: beforeHeight }, { timeout: 4000 });
      } catch (err) {
        const snap = await geometry(mode);
        const text = await livePage.locator(`[data-testid="live-units-${mode}"]`).innerText();
        throw new Error(`T69 ${mode} 流式增高未反映到 scrollHeight prev=${beforeHeight} now=${JSON.stringify(snap)} text=${text.slice(0, 240)}`);
      }
      await frames();
      const before = await geometry(mode);
      await livePage.evaluate((which) => window.__liveUnits[which].prepend(), mode);
      try {
        await livePage.waitForFunction((which) => {
          const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
          return Boolean(scroller?.querySelector(`[data-find-member="older-${which}"]`));
        }, mode, { timeout: 4000 });
      } catch (err) {
        const text = await livePage.locator(`[data-testid="live-units-${mode}"]`).innerText();
        throw new Error(`T69 ${mode} 前插未进 DOM text=${text.slice(0, 300)}`);
      }
      await frames();
      const after = await geometry(mode);
      return { before, after };
    }

    const follow = await growThenPrepend("follow");
    const followDelta = follow.after.top - follow.before.top;
    console.log(`[T69 follow] ${JSON.stringify({ before: follow.before, after: follow.after, delta: followDelta })}`);
    if (follow.before.missing || follow.after.missing) {
      throw new Error(`T69 贴底锚点没有真实几何: ${JSON.stringify(follow)}`);
    }
    // Chromium lays the prepended block on a fractional pixel. The fixed build
    // stays pinned (distance 0) and the anchor moves by a fraction of a pixel;
    // the pre-fix build moves it by the whole prepend (~190px). 1px still
    // separates those and matches the subpixel slack already used by TOUCH_MIN.
    if (Math.abs(followDelta) > 1) {
      throw new Error(`T69 贴底前插位移 ${followDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify(follow)}`);
    }
    if (follow.after.following !== true) {
      throw new Error(`T69 贴底补页后跟随被清掉: ${JSON.stringify(follow.after)}`);
    }
    if (!(follow.after.distance < 2)) {
      throw new Error(`T69 贴底补页后离开了底部: ${JSON.stringify(follow.after)}`);
    }
    if (!(follow.after.scrollHeight > follow.before.scrollHeight + 20)) {
      throw new Error(`T69 贴底 scrollHeight 没有随前插变高: ${JSON.stringify(follow)}`);
    }
    if (follow.after.button) throw new Error("T69 贴底仍出现手动加载更早按钮");

    const away = await growThenPrepend("away");
    const awayDelta = away.after.top - away.before.top;
    console.log(`[T69 away] ${JSON.stringify({ before: away.before, after: away.after, delta: awayDelta })}`);
    if (away.before.missing || away.after.missing) {
      throw new Error(`T69 离底锚点没有真实几何: ${JSON.stringify(away)}`);
    }
    if (Math.abs(awayDelta) > 1) {
      throw new Error(`T69 离底前插位移 ${awayDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify(away)}`);
    }
    if (away.after.button) throw new Error("T69 离底仍出现手动加载更早按钮");
    if (away.after.following !== false) {
      throw new Error(`T69 离底补页后被拉回跟随: ${JSON.stringify(away.after)}`);
    }
    if (!(away.after.scrollHeight > away.before.scrollHeight + 20)) {
      throw new Error(`T69 离底 scrollHeight 没有随前插变高: ${JSON.stringify(away)}`);
    }

    await livePage.evaluate(() => window.__liveUnits.gesture.grow());
    await frames();
    const gestureScroller = livePage.getByTestId("live-units-gesture");
    await gestureScroller.hover();
    await gestureScroller.evaluate((node) => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -140, bubbles: true, cancelable: true }));
      if (!(node instanceof HTMLElement)) return;
      node.scrollTop = Math.max(0, node.scrollTop - 120);
      node.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await livePage.waitForTimeout(280);
    const gestured = await geometry("gesture");
    if (gestured.following !== false) {
      throw new Error(`T69 上滑后仍在跟随: ${JSON.stringify(gestured)}`);
    }
    await livePage.evaluate(() => window.__liveUnits.gesture.prepend());
    await livePage.waitForFunction(() => Boolean(
      document.querySelector('[data-testid="live-units-gesture"] [data-find-member="older-gesture"]'),
    ), null, { timeout: 4000 });
    await frames();
    await livePage.waitForTimeout(280);
    const gestureAfter = await geometry("gesture");
    const gestureDelta = gestureAfter.top - gestured.top;
    console.log(`[T69 gesture] ${JSON.stringify({ before: gestured, after: gestureAfter, delta: gestureDelta })}`);
    if (gestureAfter.following !== false) {
      throw new Error(`T69 上滑手势后补页结束又恢复了跟随: ${JSON.stringify(gestureAfter)}`);
    }
    if (gestureAfter.missing || gestured.missing) {
      throw new Error(`T69 手势锚点没有真实几何: ${JSON.stringify({ before: gestured, after: gestureAfter })}`);
    }
    if (Math.abs(gestureDelta) > 1) {
      throw new Error(`T69 上滑后前插位移 ${gestureDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify({ before: gestured, after: gestureAfter })}`);
    }
    if (gestureAfter.button) throw new Error("T69 手势场景出现手动加载更早按钮");
  } finally {
    screenshotPage = previousShot;
    await livePage.close();
  }
});

await check("T72 INC-20261015-RESUME-REPLAY-LAG: a completion inside the reload replay backlog settles at once and syncs history", async () => {
  const result = await page.evaluate(() => window.__replayDrive.runResumeReplayCompletion());
  if (
    result.settledMs === null || result.settledMs > 1000 ||
    result.syncCalls < 1 ||
    result.textLength !== result.expectedLength ||
    result.domStartCount !== 1 || result.domEndCount !== 1
  ) {
    throw new Error(`重放积压中的完成帧没有立即收口/对账:${JSON.stringify(result)}`);
  }
});

await check("T20 预览用例结束后主 harness 页面未被摧毁", async () => {
  const alive = await page.evaluate(() => ({
    root: Boolean(document.querySelector("#root")),
    roots: document.querySelectorAll("[id$='-root']").length,
  }));
  if (!alive.root) throw new Error("主 harness #root 已消失(预览用例摧毁了共享页面)");
  if (alive.roots < 10) throw new Error(`主 harness 挂载根节点只剩 ${alive.roots} 个,应 ≥10`);
});

const missingCases = expectedCaseIds.filter((id) => !executedCaseIds.has(id));
if (missingCases.length > 0) {
  failed += 1;
  console.error(
    `not ok - 用例清单门:cases.json 声明的用例未执行 → ${missingCases.join(", ")}` +
      "\n  (删用例必须同步改 packages/web-react/browser-tests/cases.json)",
  );
}

// 用例区间之外(harness 启动、用例间隙)出现的运行时错误同样 fail,不许漏网。
const tailErrors = runtimeErrors.slice(reportedErrorCount);
if (tailErrors.length > 0) {
  failed += 1;
  console.error(`not ok - 用例区间之外出现运行时错误:\n  ${formatRuntimeErrors(tailErrors)}`);
}

await previewContext.close();
await mobileContext.close();
await browser.close();
console.log(
  failed === 0
    ? `browser-tests: ${caseIndex} 全过(清单 ${expectedCaseIds.length} 条全部执行)`
    : `browser-tests: ${failed} 个失败`,
);
process.exit(failed === 0 ? 0 : 1);
