import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectJourneyModel } from "./journey-browser.mjs";
import { assertOutbound, parseFrame, turnEvidence, turnPolicy, continuationCode, continuationPrompts, assertSameSession, assertContinuationAnswer } from "./user-contract.mjs";

export function newSessionButton(page) {
  // OCV5-992 renamed the persistent sidebar primary button to "新建任务" (with sr-only "（新建会话）"),
  // while sidebar-empty-all still briefly renders a "新建会话" button before sessions hydrate.
  // Match the persistent [data-sidebar-new] primary button first, falling back to exact role/text
  // for older releases and synthetic test fixtures.
  return page
    .locator('[data-sidebar-new] button[data-product-feature="chat-basics"]')
    .or(page.getByRole("button", { name: /^(新建任务|新建会话)$/ }))
    .or(page.getByText(/^(新建任务|新建会话)$/))
    .first();
}

export async function coldUiLogin(page, options, password) {
  // A fresh context has no cookies, IndexedDB or service workers. Clear web storage
  // once on the landing page, never add an init script that would erase UI login.
  const pageErrors = [];
  // OCV5-437:只记计数查不出是哪一块、为什么。按路径(不带 query,防带出令牌)记网络错误/HTTP 状态;
  // Chromium 对 404 脚本既给 response 又给 requestfailed(ERR_ABORTED),同一路径合并成一条。
  const scriptReasons = new Map();
  let networkChangedTimer = null;
  let triggerNetworkChanged = null;
  const isPureNetworkChanged = () =>
    pageErrors.length === 0 &&
    scriptReasons.size > 0 &&
    [...scriptReasons.values()].every((reasons) => reasons.every((r) => r === "net::ERR_NETWORK_CHANGED"));
  const scheduleNetworkChangedCheck = () => {
    if (!triggerNetworkChanged || networkChangedTimer) return;
    networkChangedTimer = setTimeout(() => {
      networkChangedTimer = null;
      if (isPureNetworkChanged()) triggerNetworkChanged?.();
    }, 400);
  };
  const clearNetworkChangedTimer = () => {
    if (networkChangedTimer) {
      clearTimeout(networkChangedTimer);
      networkChangedTimer = null;
    }
  };
  const noteScript = (url, reason) => {
    let path = url;
    try { path = new URL(url).pathname; } catch {}
    const reasons = scriptReasons.get(path) ?? [];
    if (!reasons.includes(reason)) reasons.push(reason);
    scriptReasons.set(path, reasons);
    if (reason === "net::ERR_NETWORK_CHANGED") scheduleNetworkChangedCheck();
  };
  const onPageError = (error) => { if (pageErrors.length < 3) pageErrors.push(error.name); };
  const onRequestFailed = (request) => {
    if (request.resourceType() === "script") noteScript(request.url(), request.failure()?.errorText ?? "failed");
  };
  const onResponse = (response) => {
    if (response.request().resourceType() === "script" && response.status() >= 400) {
      noteScript(response.url(), `HTTP ${response.status()}`);
    }
  };
  page.on("pageerror", onPageError);
  page.on("requestfailed", onRequestFailed);
  page.on("response", onResponse);
  const totalTimeoutMs = options.renderTimeoutMs ?? 60_000;
  const maxNetworkChangedRetries = options.networkChangedRetries ?? 2;
  const networkChangedRetryDelayMs = options.networkChangedRetryDelayMs ?? 750;
  const deadline = Date.now() + totalTimeoutMs;
  const gotoColdLanding = async () => {
    const landing = await page.goto(options.base, { waitUntil: "domcontentloaded" });
    if (!landing?.ok()) throw new Error(`Cold landing HTTP ${landing?.status() ?? "no response"}`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    if (await page.evaluate(() => localStorage.getItem("oc_auth_hint")) !== null) throw new Error("Cold context contains auth hint");
  };
  try {
    for (let attempt = 0; ; attempt++) {
      pageErrors.length = 0;
      scriptReasons.clear();
      clearNetworkChangedTimer();
      const networkChangedPromise = attempt < maxNetworkChangedRetries
        ? new Promise((resolve) => { triggerNetworkChanged = () => resolve("network_changed"); })
        : null;
      try {
        await gotoColdLanding();
      } catch (navErr) {
        if (
          attempt < maxNetworkChangedRetries &&
          String(navErr?.message ?? "").includes("ERR_NETWORK_CHANGED") &&
          deadline - Date.now() > networkChangedRetryDelayMs + 1_000
        ) {
          triggerNetworkChanged = null;
          clearNetworkChangedTimer();
          await new Promise((resolve) => setTimeout(resolve, networkChangedRetryDelayMs));
          continue;
        }
        throw navErr;
      }
      const remainingMs = Math.max(1_000, deadline - Date.now());
      // A cold master can be healthy before its browser has fetched and executed
      // the UI bundle. Keep the real login requirement; only extend that bounded
      // render wait, never substitute an API login or reuse an authenticated page.
      // Transient host netlink churn (e.g. Docker veth/bridge events right after
      // cutover) can abort in-flight ES module fetches with net::ERR_NETWORK_CHANGED;
      // reload at most maxNetworkChangedRetries times when that is the sole script error.
      const loginReady = page.getByRole("button", { name: "登录", exact: true }).first()
        .waitFor({ state: "visible", timeout: remainingMs })
        .then(() => "ready");
      const outcome = networkChangedPromise
        ? await Promise.race([loginReady, networkChangedPromise])
        : await loginReady;
      triggerNetworkChanged = null;
      clearNetworkChangedTimer();
      if (outcome === "ready") break;
      loginReady.catch(() => {});
      if (deadline - Date.now() <= networkChangedRetryDelayMs + 1_000) {
        throw new Error("Cold login timeout after ERR_NETWORK_CHANGED");
      }
      await new Promise((resolve) => setTimeout(resolve, networkChangedRetryDelayMs));
    }
  } catch (err) {
    if (err instanceof Error && /^Cold landing HTTP |^Cold context contains auth hint/.test(err.message)) {
      throw err;
    }
    const state = await page.evaluate(() => ({ readyState: document.readyState,
      rootChildren: document.getElementById("root")?.childElementCount ?? -1,
      rootText: (document.getElementById("root")?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 80) }))
      .catch(() => ({ readyState: "unavailable", rootChildren: -1, rootText: "" }));
    const scriptFailures = [...scriptReasons].slice(0, 3).map(([path, reasons]) => `${path} ${reasons.join(", ")}`);
    throw new Error(`Cold login not rendered: ${JSON.stringify({
      ...state, pageErrors, failedScripts: scriptReasons.size, scriptFailures })}`);
  } finally {
    triggerNetworkChanged = null;
    clearNetworkChangedTimer();
    page.off("pageerror", onPageError);
    page.off("requestfailed", onRequestFailed);
    page.off("response", onResponse);
  }
  await page.getByRole("button", { name: "登录", exact: true }).first().click();
  const form = page.locator('form').filter({ has: page.locator('input[type="password"]') });
  await form.locator('input[type="email"]').fill(options.email);
  await form.locator('input[type="password"]').fill(password);
  // Observe the actual UI submission, never call auth API or supply a token.
  const submitted = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/login" && r.request().method() === "POST");
  await Promise.all([submitted.then((r) => { if (!r.ok()) throw new Error(`UI login HTTP ${r.status()}`); }), form.getByRole("button", { name: "登录", exact: true }).click()]);
  await newSessionButton(page).waitFor({ state: "visible" });
  const url = new URL(page.url());
  if (url.origin !== options.base || /login|register|reset/i.test(url.pathname + url.hash)) throw new Error("Login did not reach the application URL");
  await newSession(page);
}
export async function newSession(page) {
  await newSessionButton(page).click();
  await page.locator("textarea").first().waitFor({ state: "visible" });
  // Visibility alone can still match the previous session while React commits
  // the navigation. Establish a genuinely empty session before capturing rows.
  await page.waitForFunction(() => {
    const input = document.querySelector("textarea");
    return input && input.value === "" && document.querySelectorAll('[data-testid="assistant-row"]').length === 0;
  }, undefined, { timeout: 20_000, polling: 50 });
}

// Route only chat sockets and preserve every non-turn frame. In dry mode the real
// browser send is observed but never forwarded to the server (zero inference).
export async function installTurnProbe(context, base, cost) {
  const sent = [], received = [], writes = [], catalogs = [];
  const probe = { sent, received, writes, catalogs, liveTexts: new Set(), connects: 0 };
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin === base && /^\/api\/sessions\/[^/]+$/.test(u.pathname) && ["PUT", "PATCH"].includes(r.method())) {
      try { writes.push({ peer: decodeURIComponent(u.pathname.split("/").pop()), body: r.postDataJSON() }); } catch { /* invalid JSON cannot satisfy a proof */ }
    }
  });
  context.on("response", (r) => {
    if (new URL(r.url()).origin === base && new URL(r.url()).pathname === "/api/public/models" && r.ok()) {
      const pending = r.json().then((b) => b.models ?? []).catch(() => []);
      catalogs.push(pending);
    }
  });
  const expected = new URL(base);
  await context.routeWebSocket((url) => url.host === expected.host && url.pathname.startsWith("/ws"), (ws) => {
    const server = ws.connectToServer();
    probe.connects += 1;
    ws.onMessage((raw) => {
      const f = parseFrame(raw);
      if (f?.type === "inbound.message") {
        sent.push(f);
        if (!probe.liveTexts.has(f.content?.text)) return;
      }
      server.send(raw);
    });
    server.onMessage((raw) => { const f = parseFrame(raw); if (f) received.push(Object.assign(f, { __at: Date.now() })); ws.send(raw); });
  });
  return probe;
}

// OCV5-431: the 发送 click for C2 and every C3 turn. A trusted mouse click at the button's
// centre after the checks locator.click makes (visible, enabled, stable, hit target), but
// without its post-click navigation barrier: on 2026-10-15 (#748 first train) that barrier
// waited 20s ("click action done - waiting for scheduled navigations to finish") while the
// app had already queued the message. The verdict stays with the outbound frame / turn
// evidence the caller waits for. Navigation requests issued during the click are reported
// so the next occurrence names its trigger.
export async function clickSend(page, log = console.log, timeout = 20_000) {
  const button = page.getByRole("button", { name: "发送", exact: true });
  await button.waitFor({ state: "visible", timeout });
  await button.scrollIntoViewIfNeeded({ timeout });
  const deadline = Date.now() + timeout;
  let box = null;
  for (;;) {
    const enabled = await button.isEnabled();
    const next = enabled ? await button.boundingBox() : null;
    if (next && box && next.x === box.x && next.y === box.y && next.width === box.width && next.height === box.height) break;
    box = next;
    if (Date.now() >= deadline) throw new Error(enabled ? "发送 button never became stable" : "发送 button stayed disabled");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cover = await page.evaluate(({ x, y }) => {
    const el = document.elementFromPoint(x, y);
    if (el?.closest('button[aria-label="发送"]')) return null;
    if (!el) return "nothing";
    const role = el.getAttribute("role");
    const label = el.getAttribute("aria-label");
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${role ? `[role=${role}]` : ""}${label ? `[aria-label=${label}]` : ""}`;
  }, { x, y });
  if (cover) throw new Error(`发送 button is covered by ${cover}`);
  const navigations = [];
  const onRequest = (request) => {
    if (!request.isNavigationRequest()) return;
    navigations.push(`${request.frame() === page.mainFrame() ? "main" : "sub"} ${new URL(request.url()).pathname}`);
  };
  page.on("request", onRequest);
  try {
    await page.mouse.click(x, y);
    await new Promise((resolve) => setTimeout(resolve, 250));
  } finally {
    page.off("request", onRequest);
  }
  if (navigations.length) log(`# warn send_click_navigation_request ${JSON.stringify(navigations.slice(0, 3))}`);
}
export async function sendContractTurn(page, probe, { model, engine, catalog, cost, requireHttpModel = false, text = `R2-${crypto.randomUUID()} 请只回答数字2，不使用工具。` }) {
  if (turnPolicy(cost).forward) probe.liveTexts.add(text);
  const rowsBefore = await page.getByTestId("assistant-row").count();
  await page.locator("textarea").first().fill(text);
  await clickSend(page);
  // Bridge the observer into an event-driven page wait; timers here bound the
  // observer only, not retries of the test or of a message.
  const sent = await waitUntil(() => probe.sent.find((f) => f.content?.text === text), 20_000, "No outbound chat frame");
  assertOutbound(sent, { model, text, engine }, catalog);
  if (requireHttpModel) {
    await waitUntil(() => probe.writes.some((w) => w.peer === sent.peer.id && w.body?.modelId === model), 20_000, "Session HTTP body.modelId mismatch");
  }
  if (!turnPolicy(cost).waitForCompletion) return { sent };
  await waitUntil(() => {
    const evidence = turnEvidence(probe.received, sent);
    if (evidence.error) throw new Error("Exact turn returned an error");
    return evidence.complete;
  }, 180_000, "Exact turn did not complete");
  await waitTurnUiSettled(page, rowsBefore, {
    model,
    recheck: () => turnEvidence(probe.received, sent),
    timeline: () => turnTimeline(probe.received, sent),
  });
  if (await page.getByTestId("assistant-row").last().locator('[role="alert"]').count() || await page.getByText(/发送失败|消息暂未安全送达/).count()) throw new Error("Turn finished with a failure card");
  return { sent };
}
// C3 per model (OCV5-405): turn 1 carries a random code, turn 2 in the same
// session must give it back. Dry mode never forwards, so there is nothing to
// continue from; that is reported, not counted as a continuation pass.
export async function runContinuationTurns(page, probe, turn, log = console.log) {
  const code = continuationCode();
  const prompts = continuationPrompts(code);
  const first = await sendContractTurn(page, probe, { ...turn, text: prompts.first });
  if (!turnPolicy(turn.cost).waitForCompletion) {
    log(`# continuation model=${turn.model} not executed (cost=${turn.cost})`);
    return { executed: false };
  }
  const second = await sendContractTurn(page, probe, { ...turn, text: prompts.second });
  assertSameSession(first.sent, second.sent);
  assertContinuationAnswer(await lastAssistantText(page), code);
  await assertSessionClean(page, probe, [first.sent, second.sent]);
  log(`# continuation model=${turn.model} turns=2 same_session=ok recall=ok`);
  return { executed: true, sent: [first.sent, second.sent] };
}
// Text the user actually sees in the newest assistant row (timeline projection,
// so CCB answers that only reach the tape are included).
export async function lastAssistantText(page) {
  return (await page.getByTestId("assistant-row").last().locator(".prose").textContent())?.trim() ?? "";
}
// Retryable failures must stay invisible: after both turns no row of the session
// may carry a failure card, and no earlier turn may have turned into an error.
export async function assertSessionClean(page, probe, sentFrames) {
  if (await page.locator('[data-testid="assistant-row"] [role="alert"]').count() || await page.getByText(/发送失败|消息暂未安全送达/).count()) throw new Error("Session shows a failure card after the continuation turn");
  for (const sent of sentFrames) {
    const evidence = turnEvidence(probe.received, sent);
    if (evidence.error || !evidence.complete) throw new Error(`Session turn lost completion or returned an error (complete=${evidence.complete}, error=${evidence.error})`);
  }
}
// ── UI 收尾等待(2026-10-08 冒烟健壮性)──
// 进入这里时,后端已经给出本轮权威完成证据:服务器对这条消息(同 peer + clientMessageId)发出
// isFinal 的 outbound.message,且没有任何 error 帧。UI 判据一条不放松:新 assistant 行、无流式
// 光标、composer 回到「发送」、正文非空;之后仍查失败卡。
// 只把「后端已完成、UI 还在收尾」与真失败分开:
//   · strictMs 内收尾 → 通过;
//   · 超时 → 复核后端证据(仍完成、仍无 error,否则立即按真失败处理)→ 再给一次 graceMs;
//     期间收尾 → 通过,但打印 `# warn slow_ui_settle …`,进日志供 v5-smoke-flake-report 统计;
//   · grace 仍未收尾 → 硬失败,并落证据(唯一命名的截图 + DOM 状态 + 本轮帧时间线,不含正文)。
export const UI_SETTLE_STRICT_MS = 20_000;
export const UI_SETTLE_GRACE_MS = 40_000;

function uiSettledPredicate(before) {
  const rows = document.querySelectorAll('[data-testid="assistant-row"]');
  const last = rows[rows.length - 1];
  return rows.length > before && last && !last.querySelector('.caret-blink') && document.querySelector('button[aria-label="发送"]') && last.querySelector('.prose')?.textContent?.trim();
}

async function uiState(page) {
  return page.evaluate(() => {
    const rows = document.querySelectorAll('[data-testid="assistant-row"]');
    const last = rows[rows.length - 1];
    return { rows: rows.length, hasText: Boolean(last?.querySelector('.prose')?.textContent?.trim()), caret: Boolean(last?.querySelector('.caret-blink')), send: Boolean(document.querySelector('button[aria-label="发送"]')), stop: Boolean(document.querySelector('button[aria-label="停止"]')) };
  }).catch(() => ({ unavailable: true }));
}

// 本轮帧的时间线:只记类型 / isFinal / 相对发送的毫秒数,不记正文与凭据。
export function turnTimeline(frames, sent) {
  const own = frames.filter((f) => f?.peer?.id === sent.peer.id && f.clientMessageId === sent.clientMessageId);
  const t0 = own[0]?.__at ?? 0;
  return own.map((f) => ({ type: f.type, final: f.isFinal === true, error: Boolean(f.error), ms: (f.__at ?? 0) - t0 }));
}

export function contractEvidenceBase(env = process.env) {
  const dir = env.OC_CONTRACT_ARTIFACTS || "/tmp";
  mkdirSync(dir, { recursive: true });
  return join(dir, `v5-contract-${new Date().toISOString().replace(/[:.]/g, "")}-${Math.random().toString(36).slice(2, 8)}`);
}

export async function waitTurnUiSettled(page, rowsBefore, { model, recheck, timeline = () => [], strictMs = UI_SETTLE_STRICT_MS, graceMs = UI_SETTLE_GRACE_MS, log = console.log } = {}) {
  const started = Date.now();
  const settle = (timeout) => page.waitForFunction(uiSettledPredicate, rowsBefore, { timeout, polling: 50 });
  try {
    await settle(strictMs);
    return { slow: false, settledMs: Date.now() - started };
  } catch { /* strict window missed: re-check backend, then one bounded grace window */ }
  const atStrict = await uiState(page);
  const evidence = recheck?.();
  if (!evidence?.complete || evidence.error) {
    throw new Error(`Exact turn backend evidence lost on re-check (complete=${Boolean(evidence?.complete)}, error=${Boolean(evidence?.error)}): model=${model}`);
  }
  try {
    await settle(graceMs);
  } catch {
    // 证据 best effort:目录建不出来也绝不覆盖原失败。
    let base = "unavailable";
    try { base = contractEvidenceBase(); } catch { /* evidence is best effort */ }
    try { await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 5_000 }); } catch { /* evidence is best effort */ }
    const atFail = await uiState(page);
    try {
      writeFileSync(`${base}.json`, JSON.stringify({ model, rowsBefore, strictMs, graceMs, waitedMs: Date.now() - started, atStrict, atFail, url: page.url(), timeline: timeline() }, null, 2));
    } catch { /* evidence is best effort */ }
    throw new Error(`Completed turn UI did not settle within ${strictMs + graceMs}ms after backend completion: model=${model}, before=${rowsBefore}, state=${JSON.stringify(atFail)}, evidence=${base}.{png,json}`);
  }
  const settledMs = Date.now() - started;
  log(`# warn slow_ui_settle model=${model} settled_ms=${settledMs} strict_ms=${strictMs} state_at_strict=${JSON.stringify(atStrict)}`);
  return { slow: true, settledMs };
}
/** OCV5-429: the bridge confirmed the container relay (ensureRunning done). Prewarm only. */
export async function waitRelayReady(probe, timeout) {
  return waitUntil(() => probe.received.find((f) => f.type === "sys.relay_ready"), timeout, "Canary relay not ready");
}
export async function waitUntil(check, timeout, message) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
export { selectJourneyModel };
