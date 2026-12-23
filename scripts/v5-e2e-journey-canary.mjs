// v5 部署 smoke:真浏览器用户旅程 canary(E2E journey gate)。
//
// 背景(2026-07-18 附件事故):「点击添加附件无反应」的回归上线约 20 小时才被用户
// 报障 —— turn canary 只覆盖 WS 契约,健康端点不点 UI,前端交互层是自动化盲区,
// 用户成了人肉 canary。本脚本用真 Chromium(受信事件)走一遍核心用户旅程,作为
// 部署后的 UI 层验收门:
//   J1 登录表单形态断言(widget 必须在 + turnstile_bypass 必须 false)+ API 登录种 cookie
//      (2026-07-26 安全整改:全局旁路改账号级白名单,widget 对 headless 出交互挑战解不了,
//       故登录本体走 API;表单形态仍被断言,反而多了一条'旁路被偷偷打开'的活体探针)
//   J2 附件全链:一级回形针「添加附件」→ filechooser 真实弹出 → 真实上传 → chip done
//   J3 目标全链:「+」菜单 → 创建目标 → active 可见 → 清除并恢复未设置
//   J4 带附件发送:消息上屏 + 附件区清空
//   J5 送达硬断言:失败签名零容忍 + 助手回复完成且最终正文含附件秘密探针
//      (2026-07-18 受理竞态事故裁定:乐观上屏≠送达 —— 旧 J4 只断言上屏,新会话首发
//      必挂的回归穿门而过;WS smoke turn 走的不是 UI 发送路径,盖不住这一层。J5 等一轮
//      真回复,与 smoke turn 的等待窗有意冗余 —— 两者路径不同,冗余即覆盖)
//
// 运行形态:在**部署发起机**(本机)执行,自建 ssh 隧道访问 kl-mirror 的 master 端口
// (kl-mirror 无浏览器;隧道由本进程 spawn/回收,libuv 不继承部署锁 fd,不会占住
// /var/lock/oc-v5-deploy.lock)。浏览器解析见 scripts/lib/resolve-browser.mjs。
//
// 失败语义(第一期,2026-07-18 裁定):fail-loud 非零退出 = 部署判定失败,但**不进
// 自动回滚链** —— UI 断言存在文案/选择器漂移的假阳性面,自动整 release 回滚代价
// 不对称;跑稳(连续两周零假阳性)后再升级进 validation_failure 链。V5_SMOKE_E2E=0
// 显式豁免(紧急场景;默认必跑)。
//
// 环境变量:
//   V5_E2E_SSH_HOST(默认 kl-mirror)  V5_E2E_REMOTE_PORT(默认 18790)
//   V5_E2E_BASE  若设(例 http://127.0.0.1:18790),直连该 origin,不建 ssh 隧道(本地/selfhost 复现)
//   V5_CANARY_EMAIL(默认 v5-canary@claudeai.chat)
//   V5_CANARY_PASSWORD_FILE(默认 /root/.secrets/v5-canary.password,经 ssh 读远端 —— 单一权威在 kl-mirror)
//   V5_CANARY_PASSWORD  若设则用此密码,不再 ssh 读 PASSWORD_FILE(仅本地复现;生产部署仍走文件)
//   OC_E2E_BROWSER(浏览器路径覆盖)  OC_E2E_ARTIFACTS(失败截图目录,默认 /tmp)
// 退出码:0=旅程全过;1=断言失败;2=环境错误(浏览器/隧道/凭据)。两者都算门失败,
// 错误信息区分排查方向。
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchJourneyBrowser, selectJourneyModel, waitJourneyUserRow, settleJourneyGoalTurn } from "./lib/journey-browser.mjs";
import { waitJ5Delivered } from "./lib/journey-j5.mjs";
import { selectJourneyValidation } from "./lib/v5-validation-journey.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let journeyValidation;
try {
  journeyValidation = selectJourneyValidation(process.argv.slice(2));
} catch (err) {
  fatal(2, `validation scope: ${err.message}`);
}

const SSH_HOST = process.env.V5_E2E_SSH_HOST ?? "kl-mirror";
const REMOTE_PORT = Number(process.env.V5_E2E_REMOTE_PORT ?? 18790);
const DIRECT_BASE = (process.env.V5_E2E_BASE ?? "").replace(/\/$/, "");
const EMAIL = process.env.V5_CANARY_EMAIL ?? "v5-canary@claudeai.chat";
const PASSWORD_FILE = process.env.V5_CANARY_PASSWORD_FILE ?? "/root/.secrets/v5-canary.password";
const ARTIFACTS = process.env.OC_E2E_ARTIFACTS ?? tmpdir();
const STEP_TIMEOUT = 20_000;
/**
 * 冷启动窗口专用超时:**只给 J1 的首屏落地用**,其余步骤一律守 STEP_TIMEOUT。
 *
 * 本门挂在切流之后立即执行,此刻 master 刚重启,正在加载 pricing / catalog / host
 * identity。App boot 的第一发 `/api/auth/refresh` 因此会明显变慢,而营销首页是
 * `lazy()` 组件 —— boot 未落定就没有可点的「登录」。这与前端资源快慢无关:
 * 2026-07-26 实测(每轮全新缓存、纯静态 serve、各 3 次)旧 dist 中位 1887ms、
 * 新 dist 中位 1750ms,而那次线上失败耗时 20107ms —— 只超阈值 107ms,是被冷启动
 * 拖过线的假阳性,却触发了整批 dist 回滚。
 *
 * 这正是本仓既有铁律「重启后禁止即时探针,要绝对截止轮询」在 UI 门上的同款体现:
 * 不是放宽断言,而是把"服务尚未 ready"与"页面真的坏了"分开 —— 后续步骤仍是严格的
 * 20s,任何真实交互回归照样拦得住。
 */
const BOOT_TIMEOUT = 60_000;
/** J3 是冷启后首个触碰用户容器的回合，给 settle 留足 60s（仍受 PRE_J5_TIMEOUT=240s 总预算约束）。 */
const GOAL_SETTLE_TIMEOUT = 60_000;
/** J1-J4 的总防挂预算；进入 J5 后改由 TURN_WAIT_TIMEOUT 单独计时。 */
const PRE_J5_TIMEOUT = 240_000;
/**
 * 旅程默认使用现役公开模型 DeepSeek（deepseek-v4-flash；原 grok-build 已在商业版下线隐藏）。
 * 双引擎真 turn 矩阵覆盖 Antigravity（antigravity-gemini-4-neon）+ CCB（deepseek-v4-flash）；
 * UI 旅程固定选公开稳定的 deepseek-v4-flash，既验证真实模型选择器与完整 J1-J5 路径，
 * 也避免并行跑门时与 Antigravity 单账号池竞争额度。
 */
// The explicit, bound batch scope selects one model for the entire J1-J5 journey,
// including the J3 goal auto-start in this same session. Default is deepseek-v4-flash.
const JOURNEY_MODEL_ID = journeyValidation.model;
const journeyModelLog = journeyValidation.scope ? ` model=${JOURNEY_MODEL_ID}` : "";
if (journeyValidation.scope) {
  console.log(`e2e-journey: Grok journey SKIPPED profile=skip-grok; J1-J5 model=${JOURNEY_MODEL_ID} remains required`);
}
/**
 * J5 等一轮真回复的上限。2026-07-28 两次生产慢轮分别在 122.53s / 126.70s
 * 正常 completed，120s 会把真实成功误判成挂起；180s 只扩等待窗，失败签名与附件
 * 探针等成功判据仍保持不变。
 */
const TURN_WAIT_TIMEOUT = 180_000;
/**
 * J5 到 TURN_WAIT_TIMEOUT 仍未判定时的**一次**有界宽限(2026-10-08 冒烟健壮性)。只有后端权威
 * 证据先成立才给:kl-mirror 上本 canary 的 assistant turn-tape 记录里已出现本次附件秘密探针
 * (探针随机唯一,不会与并行的双引擎 smoke turn 混淆)。宽限期内 UI 判据一条不放松;收尾即通过但
 * 打印 `warn slow_ui_settle` 供 v5-smoke-flake-report 统计,仍未收尾照样失败。查不到/查询失败 = 不宽限。
 */
const J5_BACKEND_GRACE = 60_000;
const V5_ENV_PATH = process.env.V5_ENV ?? "/etc/openclaude/commercial-v5.env";

/** 只读核对后端是否已落下含探针的 assistant 回复。返回 { checked, found, detail }。 */
function backendReplyHasProbe(probeToken) {
  if (DIRECT_BASE) return { checked: false, found: false, detail: "direct-base mode: no backend access" };
  if (!/^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(EMAIL) || !/^OC_ATTACH_[a-z0-9_]+$/.test(probeToken) || !/^\/[A-Za-z0-9._\/-]+$/.test(V5_ENV_PATH)) {
    return { checked: false, found: false, detail: "refused: unexpected email/probe/env path shape" };
  }
  const sql = [
    "BEGIN READ ONLY;",
    "SELECT 'n=' || count(*) FROM client_session_turn_tape_model_records r",
    " WHERE r.user_id = 'c:' || (SELECT id::text FROM users WHERE email = :'email')",
    "   AND r.role = 'assistant' AND position(:'probe' in r.semantic_text) > 0;",
    "COMMIT;",
  ].join("\n");
  try {
    const out = execFileSync("ssh", [SSH_HOST,
      `set -a; . ${V5_ENV_PATH}; set +a; psql "$DATABASE_URL" -X -At -v ON_ERROR_STOP=1 -v email=${EMAIL} -v probe=${probeToken}`],
      { input: sql, encoding: "utf8", timeout: 20_000, stdio: ["pipe", "pipe", "ignore"] });
    const m = /^n=(\d+)$/m.exec(out);
    if (!m) return { checked: false, found: false, detail: "unparseable backend answer" };
    return { checked: true, found: Number(m[1]) > 0, detail: `assistant tape records with probe: ${m[1]}` };
  } catch (err) {
    return { checked: false, found: false, detail: `backend query failed: ${String(err?.message ?? err).split("\n")[0].slice(0, 120)}` };
  }
}
let j5Evidence = null;
let journeyModelLabel = "";

function fatal(code, msg) {
  console.error(`e2e-journey: ${msg}`);
  process.exit(code);
}
const preJ5Timer = setTimeout(() => fatal(1, "J1-J4 在总防挂预算内未完成"), PRE_J5_TIMEOUT);

// ── 凭据(单一权威在 kl-mirror,不落本机副本;本地复现可走 V5_CANARY_PASSWORD)──
let password;
if (process.env.V5_CANARY_PASSWORD) {
  password = process.env.V5_CANARY_PASSWORD.trim();
} else {
  try {
    password = execFileSync("ssh", [SSH_HOST, `cat ${PASSWORD_FILE}`], { encoding: "utf8" }).trim();
  } catch (err) {
    fatal(2, `无法读取 canary 密码(ssh ${SSH_HOST} cat ${PASSWORD_FILE}): ${err.message}`);
  }
}
if (!password) fatal(2, "canary 密码为空");

// ── ssh 隧道(本进程管理,退出必回收)。V5_E2E_BASE 直连时跳过。─────────────
async function freePort() {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

let tunnel = null;
let tunnelStderr = "";
const cleanupTunnel = () => {
  if (!tunnel) return;
  try {
    tunnel.kill("SIGTERM");
  } catch {}
};
process.on("exit", cleanupTunnel);

async function waitPort(port, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (tunnel && tunnel.exitCode !== null) {
      fatal(2, `ssh 隧道进程提前退出(code=${tunnel.exitCode}): ${tunnelStderr.slice(0, 300)}`);
    }
    const ok = await new Promise((resolve) => {
      const sock = connect({ port, host: "127.0.0.1" }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on("error", () => resolve(false));
      sock.setTimeout(1000, () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  fatal(2, `ssh 隧道未在 15s 内就绪: ${tunnelStderr.slice(0, 300)}`);
}

let BASE;
if (DIRECT_BASE) {
  BASE = DIRECT_BASE;
} else {
  const localPort = await freePort();
  tunnel = spawn(
    "ssh",
    ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "BatchMode=yes", "-L", `${localPort}:127.0.0.1:${REMOTE_PORT}`, SSH_HOST],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  tunnel.stderr.on("data", (d) => (tunnelStderr += d));
  await waitPort(localPort, 15_000);
  BASE = `http://127.0.0.1:${localPort}`;
}
const cookieDomain = new URL(BASE).hostname;

// ── 浏览器旅程 ───────────────────────────────────────────────────────────
let browser;
try {
  browser = await launchJourneyBrowser();
} catch (err) {
  fatal(2, `浏览器不可用: ${err.message}`);
}

const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
// Turnstile 装载探针:只看"有没有去拉 api.js",不看 DOM —— 理由见 J1 里的长注释。
let turnstileScriptRequested = false;
let sessionGoalsEnabled = false;
page.on("request", (req) => {
  if (req.url().includes("challenges.cloudflare.com/turnstile")) turnstileScriptRequested = true;
});
let stepName = "init";
async function step(name, fn) {
  stepName = name;
  await fn();
  console.log(`e2e-journey: ✓ ${name}${journeyModelLog}`);
}

try {
  await step("J1 登录表单形态断言 + API 登录种 cookie 进入应用", async () => {
    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: BOOT_TIMEOUT });
    // 根路径 = 营销首页(未登录形态),导航「登录」进 AuthGate。.first():首页存在多个
    // 登录入口(导航+CTA)时取导航首个。
    // 这一步用 BOOT_TIMEOUT:它是整个门里唯一紧贴"服务刚重启"执行的 UI 等待,
    // 落地页又是 lazy 组件,boot 未落定时 DOM 里根本没有可点的「登录」(见常量注释)。
    await page.getByText("登录", { exact: true }).first().click({ timeout: BOOT_TIMEOUT });
    // AuthGate L-11: visible label is 邮箱/密码; placeholders are example format, not the label.
    // Default getByLabel on the password field is substring and also matches the show-password toggle
    // (8c20469c1 J1: strict mode violation, 2 elements). Pin textbox + exact.
    await page.getByRole("textbox", { name: "邮箱", exact: true }).waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    await page.getByRole("textbox", { name: "密码", exact: true }).waitFor({ state: "visible", timeout: STEP_TIMEOUT });

    // ── 2026-07-26 安全整改后的形态断言 ──────────────────────────────────
    // 生产已把全局 TURNSTILE_TEST_BYPASS 摘掉(改账号级白名单),真实用户必须看到
    // Cloudflare widget。这里正向断言 widget 存在 —— 它同时是"全局旁路是否被人偷偷
    // 打开"的活体探针:旁路一旦回来,前端会走占位 token 路径,widget 消失,本断言即红。
    const publicConfig = await page.evaluate(async () => {
      const r = await fetch("/api/public/config");
      return r.ok ? await r.json() : null;
    });
    if (!publicConfig) fatal(1, "J1 读 /api/public/config 失败");
    sessionGoalsEnabled = publicConfig.feature_session_goals === true;
    // 人机验证的**强制与否是产品配置**(TURNSTILE_ENFORCE),两种状态都合法,所以断言
    // 必须先读服务端真相再决定断什么 —— 无条件断言会在关闭态让部署门恒红。
    if (publicConfig.turnstile_bypass === true) {
      console.log("e2e-journey: · turnstile 当前不强制(bypass=true),跳过 widget 装载断言");
    } else {
      // 强制态:断言前端确实在装 widget —— 判据是"页面请求了 Turnstile 的 api.js"。
      //
      // 【为什么不断言 iframe/DOM,踩过两个坑】
      //   ① 选择器不成立:Turnstile 的 iframe `src` 属性通常是 about:blank / blob,真实
      //      URL 在内部,`iframe[src*="challenges.cloudflare.com"]` 即使在公网也匹配不到。
      //   ② 环境结构性不可满足:本旅程经 ssh 隧道访问 http://127.0.0.1:<port>,而 Turnstile
      //      sitekey 按域名限制 —— 实测该路径下 Cloudflare 报 `Error: 110200`(域名不在
      //      白名单)。在这里断言 widget 可用是错的。
      //   同期公网真实域名实测:widget 正常渲染 —— 真实用户不受影响,是断言写错了。
      //
      // 请求 api.js 这一条既域名无关(隧道下照样发出)、又能抓住真正的回归类:
      // 前端不再渲染 widget(比如有人把占位 token 路径改成默认)。
      if (!turnstileScriptRequested) {
        fatal(1, "J1 强制态下未请求 Turnstile api.js —— 前端可能已不再渲染人机验证 widget");
      }
    }

    // ── 登录本体走 API,不走表单 ──────────────────────────────────────────
    // 为什么不填表单点登录:widget 会对 headless 浏览器出交互式挑战(这正是它该做的),
    // 自动化解不了。canary 邮箱在 TURNSTILE_BYPASS_ACCOUNTS 白名单里,服务端放行占位
    // token,所以 API 登录可用。拿到 refresh cookie 后种进 context,应用启动时用它换
    // access token —— 与真实用户的会话恢复路径完全一致,后续 J2-J5 的 UI 覆盖不打折。
    const res = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: EMAIL, password, turnstile_token: "x" }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      fatal(
        1,
        `J1 API 登录失败 HTTP ${res.status}:${body.slice(0, 200)}` +
          `(若是 TURNSTILE_FAILED,说明 ${EMAIL} 不在线上 TURNSTILE_BYPASS_ACCOUNTS 白名单里)`,
      );
    }
    const setCookie = res.headers.getSetCookie?.() ?? [];
    const rt = setCookie.map((c) => /(?:^|;\s*)oc_rt=([^;]+)/.exec(c)?.[1]).find(Boolean);
    if (!rt) fatal(1, "J1 登录响应里没有 oc_rt refresh cookie");
    await context.addCookies([
      {
        name: "oc_rt",
        value: rt,
        domain: cookieDomain,
        path: "/api/auth",
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);
    // 2026-09-05: 匿名访客 boot 不再必发 /api/auth/refresh(selfhost 61dd31d3e / authHint)。
    // 判据是 localStorage oc_auth_hint; Playwright 新 context 没有该标记,只种 HttpOnly
    // oc_rt 会被当成从未登录过,goto / 停在营销 Landing。真实用户经 UI 登录会写 hint;
    // canary 走 API 登录,必须在二次进入 / 前补种,与 App.test 静默续期用例同一契约。
    // 只在当前 origin 写标记,不提前 addInitScript,以免首屏未登录 Landing 误发 refresh。
    await page.evaluate(() => {
      localStorage.setItem("oc_auth_hint", "1");
    });
    await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded", timeout: STEP_TIMEOUT });

    // 登录成功的判据 = 侧栏主新建按钮出现(OCV5-992 改名为「新建任务」，兼容旧版「新建会话」;
    // composer placeholder 随 agent 名动态变化,不可作判据)。
    const sidebarNewButton = page
      .locator('[data-sidebar-new] button[data-product-feature="chat-basics"]')
      .or(page.getByRole("button", { name: /^(新建任务|新建会话)$/ }))
      .or(page.getByText(/^(新建任务|新建会话)$/))
      .first();
    await sidebarNewButton.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    // 旅程在全新会话里跑,不污染既有会话的历史。
    await sidebarNewButton.click();
    await page.locator("textarea").first().waitFor({ state: "visible", timeout: STEP_TIMEOUT });

    // 走真实模型选择器固定本轮模型，不直接改 storage/API。触发器回显菜单项的权威
    // display_name 才算选择生效；模型缺失、降级禁选或 UI 状态未更新都会 fail-loud。
    journeyModelLabel = await selectJourneyModel(page, JOURNEY_MODEL_ID, { timeout: STEP_TIMEOUT });
  });

  // J3 runs BEFORE J2 because inline session-goal creation (ComposerGoalCard UX)
  // submits through the main composer: keeping attachments empty during J3 avoids
  // sending J2's probe attachment with the goal turn and ensures a single composer
  // Stop/Send control while settling the goal turn.
  // When session goals are retired (feature_session_goals !== true), assert the
  // menu item is absent instead of trying to create a retired goal.
  if (sessionGoalsEnabled) {
    await step("J3 目标全链:菜单→创建→active 可见→清除", async () => {
      await page.getByRole("button", { name: "更多选项" }).click({ timeout: STEP_TIMEOUT });
      // ComposerPlusMenuContent: inline goal trigger is menuitem「会话目标」(data-testid="composer-menu-goal").
      const goalItem = page.getByRole("menuitem", { name: "会话目标", exact: true });
      await goalItem.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
      await goalItem.click({ timeout: STEP_TIMEOUT });
      await page.getByTestId("composer-goal-draft-chip").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
      const goalMarker = `e2e-goal-${Date.now().toString(36)}`;
      const input = page.locator("textarea").first();
      await input.fill(goalMarker);
      await page.getByRole("button", { name: "发送" }).click();

      const goalCardToggle = page.getByTestId("composer-goal-card-toggle");
      await goalCardToggle.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
      await page.getByTestId("composer-goal-status-dot").waitFor({ state: "visible", timeout: STEP_TIMEOUT });
      const toggleLabel = (await goalCardToggle.getAttribute("aria-label")) ?? "";
      if (!toggleLabel.includes(goalMarker)) {
        throw new Error(`J3 active goal card label mismatch: expected=${goalMarker} actual=${toggleLabel}`);
      }
      await page.getByTestId("composer-goal-delete-btn").click();
      await page.getByTestId("composer-goal-delete-confirm-btn").click();
      await goalCardToggle.waitFor({ state: "hidden", timeout: STEP_TIMEOUT });
      await settleJourneyGoalTurn(page, { goalMarker, timeout: GOAL_SETTLE_TIMEOUT, allowEmptySend: true });
    });
  } else {
    await step("J3 目标已退役:「+」菜单不展示会话目标", async () => {
      const moreBtn = page.getByRole("button", { name: "更多选项" });
      await moreBtn.click({ timeout: STEP_TIMEOUT });
      const menu = page.getByRole("menu").first();
      await menu.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
      const goalCount = await page.getByRole("menuitem", { name: "会话目标", exact: true }).count();
      if (goalCount > 0) {
        throw new Error("J3 feature_session_goals=false 但「会话目标」菜单项仍可见");
      }
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden", timeout: STEP_TIMEOUT });
    });
  }

  const probeName = `e2e-journey-${Date.now().toString(36)}.txt`;
  const probeToken = `OC_ATTACH_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  await step("J2 附件全链:菜单→filechooser→真实上传→chip done", async () => {
    // Composer: attach is a first-class paperclip label(role=button, accessible name 添加附件).
    const attachItem = page.getByRole("button", { name: "添加附件", exact: true });
    await attachItem.waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: STEP_TIMEOUT }),
      attachItem.click(),
    ]);
    const probePath = join(mkdtempSync(join(tmpdir(), "oc-e2e-")), probeName);
    writeFileSync(probePath, `${probeToken}\n`);
    await chooser.setFiles(probePath);
    // 必须等到 chip done 终态再放行;上传飞行中没有「重试」按钮,瞬时断言会漏掉失败。
    // done: 发送键因 doneMedia 变为可用; error: 「继续上传」出现则立刻 fail。
    await page.getByRole("button", { name: `移除 ${probeName}` }).waitFor({ state: "visible", timeout: STEP_TIMEOUT });
    const retry = page.getByRole("button", { name: `继续上传 ${probeName}` });
    const send = page.getByRole("button", { name: "发送" });
    // 必须覆盖前端 uploadFile 的最坏重试预算(5 次 × Retry-After clamp 上限 10s,
    // 外加每次请求自身的 ensure 等待),否则真上传还在合法退避就被本门判死。
    const uploadDeadline = Date.now() + 120_000;
    for (;;) {
      if ((await retry.count()) > 0) {
        throw new Error(`附件 chip 进入 error 态(真实上传失败): ${probeName}`);
      }
      if (!(await send.isDisabled())) break;
      if (Date.now() > uploadDeadline) {
        throw new Error("附件上传未在超时窗内到达 done 终态");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  const marker = `e2e journey canary ${Date.now().toString(36)}`;
  await step("J4 带附件发送:消息上屏+附件区清空", async () => {
    const input = page.locator("textarea").first();
    await input.fill(`${marker}(自动冒烟)。请读取刚上传的附件「${probeName}」第一行，并只把第一行原样回复；不要猜测、不要描述文件名。`);
    const send = page.getByRole("button", { name: "发送" });
    // 上传若未完成发送键保持禁用;等它可用(附件 done 的第二重信号)。
    const deadline = Date.now() + STEP_TIMEOUT;
    while (await send.isDisabled()) {
      if (Date.now() > deadline) throw new Error("发送按钮在超时窗内未变为可用(上传未完成?)");
      await new Promise((r) => setTimeout(r, 200));
    }
    await send.click();
    // A cost dialog is a real required UI action, not a completed send. Only
    // our chat user-row anchors J4; sidebar/composer text cannot prove admission.
    await waitJourneyUserRow(page, { marker, modelLabel: journeyModelLabel, timeout: deadline - Date.now() });
    if ((await page.getByRole("button", { name: `移除 ${probeName}` }).count()) > 0) {
      throw new Error("发送后附件区未清空");
    }
  });

  clearTimeout(preJ5Timer);
  await step("J5 送达硬断言:失败卡零容忍+最终正文含附件探针", async () => {
    // 2026-07-18 受理竞态事故:发送失败时乐观气泡照样上屏,旧断言「上屏=成功」让新会话
    // 首发必挂的回归穿门(canary 账号当场撞到、被重试语义掩蔽后门照放绿)。送达升硬门:
    //   失败判据 = ErrorBanner 签名(发送失败 / 消息暂未安全送达),一出现立即 fail;
    //   成功判据 = 新 assistant 行出现 + 流式光标消失 + composer 从「停止」恢复「发送」；
    //   新行不得含 alert（终态错误/空轮/截断都必须 fail）。不依赖回复文案或可选操作按钮。
    // 判定逻辑与判据见 scripts/lib/journey-j5.mjs(锚定本次用户消息行;超时先只读核对后端,再至多一次宽限)。
    await waitJ5Delivered(page, {
      marker,
      probeToken,
      turnWaitMs: TURN_WAIT_TIMEOUT,
      graceMs: J5_BACKEND_GRACE,
      backendCheck: () => backendReplyHasProbe(probeToken),
      onEvidence: (e) => { j5Evidence = e; },
    });
  });

  console.log(`e2e-journey: 旅程全过(登录/附件读取/${sessionGoalsEnabled ? "目标创建清除" : "目标已退役"}/发送/送达)${journeyModelLog}`);
  await browser.close();
  cleanupTunnel();
  process.exit(0);
} catch (err) {
  const shot = join(ARTIFACTS, `e2e-journey-fail-${Date.now().toString(36)}.png`);
  try {
    await page.screenshot({ path: shot, fullPage: true });
    console.error(`e2e-journey: 失败截图 ${shot}`);
    if (j5Evidence) {
      writeFileSync(`${shot}.json`, JSON.stringify(j5Evidence, null, 2));
      console.error(`e2e-journey: J5 证据 ${shot}.json`);
    }
  } catch {}
  console.error(`e2e-journey: ✗ 步骤「${stepName}」失败${journeyModelLog}: ${String(err?.message ?? err).slice(0, 500)}`);
  await browser.close().catch(() => {});
  cleanupTunnel();
  process.exit(1);
}
