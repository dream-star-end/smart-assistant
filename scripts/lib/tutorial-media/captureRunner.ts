import { encodeContainerPreviewFrame } from "../../../packages/protocol/src/containerPreview.ts";
import { TUTORIAL_MEDIA } from "../../../packages/web-react/src/lib/tutorialCatalog.ts";
import { chatReply } from "./fixtureData.ts";
import { fixtureFor } from "./fixturesDomain.ts";
import { stage } from "./scenarioHelpers.ts";
import { MANAGE_SCENARIOS } from "./scenariosManage.ts";
import { WORKSPACE_SCENARIOS } from "./scenariosWorkspace.ts";
import {
  FIXED_NOW,
  HEIGHT,
  PREVIEW_TARGET,
  PREVIEW_VIEWPORT,
  PRODUCT_HEIGHT,
  type ScenarioContext,
  type ScenarioDefinition,
  type ScenarioResult,
  type SentSessionRecord,
  WIDTH,
  errorJson,
} from "./types.ts";

export const SCENARIOS: ScenarioDefinition[] = [
  ...WORKSPACE_SCENARIOS,
  ...MANAGE_SCENARIOS,
];

export function browserInitScript(): string {
  return `(() => {
    // 非敏感登录提示仅用于触发 HTTP refresh fixture；不注入 token 或替换产品状态。
    localStorage.setItem("oc_auth_hint", "1");
    const fixed = ${JSON.stringify(Date.parse(FIXED_NOW))};
    const NativeDate = Date;
    class FixedDate extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [fixed])); }
      static now() { return fixed; }
    }
    Object.setPrototypeOf(FixedDate, NativeDate);
    globalThis.Date = FixedDate;
    let seed = 123456789;
    Math.random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    navigator.sendBeacon = () => false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {}, readText: async () => '' } });
    const track = { stop() {}, kind: 'audio', enabled: true, readyState: 'live' };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
    class TutorialMediaRecorder extends EventTarget {
      static isTypeSupported() { return true; }
      state = 'inactive';
      mimeType;
      ondataavailable = null;
      onstop = null;
      constructor(_stream, options = {}) { super(); this.mimeType = options.mimeType || 'audio/webm'; }
      start() { this.state = 'recording'; }
      stop() {
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        const event = { data: new Blob(['tutorial-audio'], { type: this.mimeType }) };
        queueMicrotask(() => { this.ondataavailable?.(event); this.onstop?.(); });
      }
      requestData() { this.ondataavailable?.({ data: new Blob(['tutorial-audio'], { type: this.mimeType }) }); }
    }
    Object.defineProperty(globalThis, 'MediaRecorder', { configurable: true, value: TutorialMediaRecorder });
  })()`;
}

export async function captureScenario(
  browser: any,
  baseUrl: string,
  definition: ScenarioDefinition,
  imagePng: Buffer,
  previewJpeg: Buffer,
): Promise<ScenarioResult> {
  const fixtureErrors: string[] = [];
  // 同一无痕录制上下文内联动 WS 与 REST 对账，不让旧默认历史覆盖新任务的真实 UI。
  const sentSessions = new Map<string, SentSessionRecord>();
  const blockedExternal = new Set<string>();
  const consoleErrors: string[] = [];
  let expectedApiKeyForbiddenResponses = 0;
  const context = await browser.newContext({
    viewport: { width: WIDTH, height: PRODUCT_HEIGHT },
    deviceScaleFactor: 1,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    colorScheme: "light",
    reducedMotion: "reduce",
    serviceWorkers: "block",
    permissions: ["microphone"],
  });
  await context.addInitScript({ content: browserInitScript() });
  const page = await context.newPage();
  page.on("response", (response: any) => {
    const url = new URL(response.url());
    if (
      url.origin === baseUrl &&
      url.pathname === "/api/me/api-keys" &&
      response.status() === 403
    )
      expectedApiKeyForbiddenResponses += 1;
  });
  page.on("console", (message: any) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error: Error) => consoleErrors.push(error.message));
  await page.route("**/*", async (route: any, request: any) => {
    const url = new URL(request.url());
    const local = url.origin === baseUrl;
    if (
      local &&
      !url.pathname.startsWith("/api/") &&
      !url.pathname.startsWith("/tutorial-fixture/")
    ) {
      await route.continue();
      return;
    }
    if (!local) {
      blockedExternal.add(url.href);
      await route.abort("blockedbyclient");
      return;
    }
    try {
      const response = await fixtureFor(
        request.method(),
        url,
        request,
        imagePng,
        sentSessions,
      );
      await route.fulfill(response);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fixtureErrors.push(message);
      await route.fulfill(errorJson(500, "UNKNOWN_TUTORIAL_FIXTURE", message));
    }
  });
  await page.routeWebSocket("**/*", (socket: any) => {
    const url = new URL(socket.url());
    if (url.origin !== baseUrl.replace(/^http/, "ws")) {
      fixtureErrors.push(`未知外部 WebSocket：${url.href}`);
      socket.close({ code: 1008, reason: "blocked" });
      return;
    }
    if (url.pathname === "/ws/container-preview") {
      const protocols = socket.protocols() as string[];
      if (
        protocols[0] !== "preview-v1" ||
        protocols[1] !== "tutorial-container-preview-ticket"
      ) {
        fixtureErrors.push(`容器网页预览协议错误：${protocols.join(",")}`);
        socket.close({ code: 1002, reason: "bad tutorial preview protocol" });
        return;
      }
      setTimeout(() => {
        socket.send(
          JSON.stringify({
            type: "preview.status",
            status: "loading",
            message: "正在载入脱敏本地页面",
          }),
        );
        socket.send(
          JSON.stringify({
            type: "preview.ready",
            protocolVersion: 1,
            url: "http://127.0.0.1:4173/",
            title: "Aurora 项目看板",
            viewport: PREVIEW_VIEWPORT,
          }),
        );
        socket.send(
          Buffer.from(
            encodeContainerPreviewFrame(
              {
                highQuality: true,
                pageRevision: 1,
                frameSequence: 1,
                pixelWidth: PREVIEW_VIEWPORT.width,
                pixelHeight: PREVIEW_VIEWPORT.height,
              },
              previewJpeg,
            ),
          ),
        );
      }, 40);
    }
    socket.onMessage((raw: string | Buffer) => {
      if (typeof raw !== "string") return;
      let message: any;
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      if (url.pathname === "/ws/voice-transcribe") {
        if (message.type === "start")
          socket.send(JSON.stringify({ type: "ready" }));
        if (message.type === "stop") {
          socket.send(JSON.stringify({ type: "stopping" }));
          socket.send(
            JSON.stringify({
              type: "polish",
              text: "请整理今天的会议结论，并列出负责人和截止时间。第一项由产品负责人在周五前确认需求，第二项由研发负责人下周二交付验收版本。所有不确定日期请明确标注，不要自动发送。",
            }),
          );
        }
        return;
      }
      if (url.pathname === "/ws/user-chat-bridge") {
        if (message.type === "ping")
          socket.send(JSON.stringify({ type: "pong" }));
        if (message.type === "inbound.hello") {
          // relay_ready 表示连接就绪，不依赖已有 peer；空白新会话也必须可发任务。
          socket.send(
            JSON.stringify({
              type: "sys.relay_ready",
              automaticRecoveryOwner: "master-v1",
            }),
          );
        }
        if (message.type === "inbound.message") {
          const reply = {
            ...chatReply(message.peer, message.agentId),
            clientMessageId: message.clientMessageId,
          };
          sentSessions.set(message.peer.id, {
            agentId: message.agentId || "main",
            messages: [
              {
                id: message.clientMessageId,
                role: "user",
                text: message.content.text,
                ts: message.ts,
                _seq: 1,
                _source: "server",
                status: "sent",
              },
              {
                id: "tutorial-reply-1",
                role: "assistant",
                text: reply.blocks[0].text,
                ts: Date.parse(FIXED_NOW),
                completedAt: Date.parse(FIXED_NOW),
                _seq: 2,
                _source: "server",
              },
            ],
          });
          socket.send(JSON.stringify(reply));
        }
        return;
      }
      if (url.pathname === "/ws/container-preview") {
        if (message.type === "preview.select")
          socket.send(
            JSON.stringify({
              type: "preview.selection",
              target: PREVIEW_TARGET,
            }),
          );
        if (message.type === "preview.resolve")
          socket.send(
            JSON.stringify({
              type: "preview.resolved",
              selector: message.selector,
              target: PREVIEW_TARGET,
            }),
          );
        if (
          [
            "preview.select",
            "preview.resolve",
            "preview.close",
            "preview.pointer",
            "preview.wheel",
            "preview.key",
            "preview.text",
            "preview.navigate",
            "preview.resize",
          ].includes(message.type)
        )
          return;
        fixtureErrors.push(`未知容器网页预览消息：${message.type}`);
        return;
      }
      fixtureErrors.push(`未知教程 WebSocket：${url.pathname}`);
      socket.close({ code: 1008, reason: "unknown tutorial socket" });
    });
  });

  try {
    await page.goto(`${baseUrl}/index.html`, { waitUntil: "domcontentloaded" });
    try {
      await page
        .locator('textarea[data-product-feature="chat-basics"]')
        .waitFor({ state: "visible", timeout: 15000 });
    } catch (error) {
      const body = await page
        .locator("body")
        .innerText()
        .catch(() => "(body 不可读)");
      throw new Error(
        `正式 App 未进入工作区。\n页面：${body}\nfixture：${fixtureErrors.join(" | ")}\nconsole：${consoleErrors.join(" | ")}`,
        { cause: error },
      );
    }
    await page.locator("aside").waitFor({ state: "visible", timeout: 8000 });
    await page.evaluate(async () => {
      try {
        await fetch("https://blocked.invalid/tutorial-network-self-test");
      } catch {
        /* 必须被 route 拦截。 */
      }
    });
    if (
      ![...blockedExternal].some((url) =>
        url.startsWith("https://blocked.invalid/"),
      )
    )
      throw new Error("外网阻断自检未命中");

    const media = TUTORIAL_MEDIA[definition.featureId];
    const scenario: ScenarioContext = {
      page,
      featureId: definition.featureId,
      caption: media.caption,
      stages: [],
      actions: [],
      assertions: [],
    };
    await stage(scenario, "真实工作区已就绪");
    await definition.run(scenario);
    if (scenario.actions.length === 0)
      throw new Error(`${definition.featureId} 缺少真实控件动作轨迹`);
    if (scenario.stages.length < 2)
      throw new Error(`${definition.featureId} 至少需要两个真实界面阶段`);
    const bodyText = await page.locator("body").innerText();
    if (fixtureErrors.length) throw new Error(fixtureErrors.join("\n"));
    let forbiddenAllowance = expectedApiKeyForbiddenResponses;
    const meaningfulConsoleErrors = consoleErrors.filter((line) => {
      if (
        /blocked\.invalid|Failed to load resource.*ERR_BLOCKED_BY_CLIENT/.test(
          line,
        )
      )
        return false;
      if (
        forbiddenAllowance > 0 &&
        line ===
          "Failed to load resource: the server responded with a status of 403 (Forbidden)"
      ) {
        forbiddenAllowance -= 1;
        return false;
      }
      return true;
    });
    if (meaningfulConsoleErrors.length)
      throw new Error(
        `浏览器控制台错误：\n${meaningfulConsoleErrors.join("\n")}`,
      );
    return {
      featureId: definition.featureId,
      caption: media.caption,
      stages: scenario.stages,
      actions: scenario.actions,
      assertions: scenario.assertions,
      bodyText,
    };
  } catch (error) {
    const body = await page
      .locator("body")
      .innerText()
      .catch(() => "(body 不可读)");
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n页面：${body}\nfixture：${fixtureErrors.join(" | ")}\nconsole：${consoleErrors.join(" | ")}`,
      { cause: error },
    );
  } finally {
    await context.close();
  }
}

export { HEIGHT };
