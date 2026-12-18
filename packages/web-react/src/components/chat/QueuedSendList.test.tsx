import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { ChatSocket } from "../../lib/chat/socket";
import {
  canSteerQueuedMessageToSwarm,
  isDefiniteSteerRejectionError,
} from "../../lib/chat/socket/pureHelpers";
import { ApiError } from "../../lib/api/http";
import {
  SessionStore,
  type StoredPendingDispatch,
  type StoredSession,
} from "../../lib/persist";
import { MessageList } from "../MessageRenderer";
import { QueuedSendList } from "./QueuedSendList";
import { prefetchMarkdownImpl } from "../Markdown";
import { loadBeforeAll } from "../../test/moduleLoad";
import { preloadToolBody } from "../tool/lazyToolBody";

// 渲染工具卡展开体的断言要等懒加载的 tool bodies;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(preloadToolBody);

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl);

afterEach(() => cleanup());

function user(partial: Partial<ChatMessage> & Pick<ChatMessage, "id" | "text">): ChatMessage {
  return { role: "user", ts: 1, ...partial };
}

describe("待发送列表", () => {
  test("OCV5-1367: 区分手动暂停与旧版残留草稿，不为缺失发送记录的文字显示空操作", () => {
    const row = user({ id: "waiting", text: "核对后再发", status: "queued" });
    const onEdit = vi.fn();
    const props = { onEdit, onDelete: vi.fn(), onSendNow: vi.fn(), onSteerToSwarm: vi.fn() };
    const { rerender } = render(<QueuedSendList {...props} paused messages={[row]} />);
    expect(screen.getByTestId("queued-send-billing-note")).toHaveTextContent("已暂停，不会自动发出");
    rerender(<QueuedSendList {...props} swarmActive messages={[{ ...row, _queueRestoreOnly: true }]} />);
    expect(screen.getByTestId("queued-send-billing-note")).toHaveTextContent("已保留草稿");
    expect(screen.queryByRole("button", { name: "立即发送" })).toBeNull();
    expect(screen.queryByRole("button", { name: "投递至当前蜂群" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "修改" }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ text: row.text }));
  });

  test("钉在输入框上方的卡片提供清晰的修改、删除与立即发送按钮，不把排队消息画进对话", () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onSendNow = vi.fn();
    const waiting = user({ id: "wait", text: "等上一轮结束再发", status: "queued" });
    render(<QueuedSendList messages={[waiting]} onEdit={onEdit} onDelete={onDelete} onSendNow={onSendNow} />);
    expect(screen.getByTestId("queued-send-list")).toBeInTheDocument();
    expect(screen.getByTestId("queued-send-billing-note")).toHaveTextContent("本轮结束后自动发出，另行计费");
    expect(screen.getByText("等上一轮结束再发")).toBeInTheDocument();
    // 单条排队不显示冗余序号
    expect(screen.queryByTestId("queued-send-order")).toBeNull();
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["修改", "删除", "立即发送"]);
    const editBtn = screen.getByRole("button", { name: "修改" });
    const deleteBtn = screen.getByRole("button", { name: "删除" });
    const sendNowBtn = screen.getByRole("button", { name: "立即发送" });
    expect(editBtn).toHaveAttribute("title", "收回输入框修改");
    expect(deleteBtn).toHaveAttribute("title", "从待发送队列移除");
    expect(sendNowBtn).toHaveAttribute("title", "停止当前回合并立即发送");
    expect(sendNowBtn).toHaveTextContent("立即发");
    for (const button of buttons) {
      expect(button.querySelector("svg")).not.toBeNull();
    }
    editBtn.click();
    deleteBtn.click();
    sendNowBtn.click();
    expect(onEdit).toHaveBeenCalledWith(waiting);
    expect(onDelete).toHaveBeenCalledWith(waiting);
    expect(onSendNow).toHaveBeenCalledWith(waiting);
  });

  test("多条排队展示顺序序号，纯附件与带附件消息展示简洁附件芯片与图片缩略预览", () => {
    const imageOnly = user({
      id: "q-img",
      text: "",
      status: "queued",
      _media: [{ kind: "image", localSrc: "blob:preview-1", filename: "design.png" }],
    });
    const multiFilesWithText = user({
      id: "q-files",
      text: "请对比这两份文档",
      status: "queued",
      _media: [
        { kind: "file", url: "/api/media/a.pdf", filename: "a.pdf" },
        { kind: "file", url: "/api/media/b.pdf", filename: "b.pdf" },
        { kind: "image", url: "/api/media/mask.png", hidden: true },
      ],
    });
    render(
      <QueuedSendList
        messages={[imageOnly, multiFilesWithText]}
        onEdit={() => {}}
        onDelete={() => {}}
        onSendNow={() => {}}
      />,
    );

    const orders = screen.getAllByTestId("queued-send-order");
    expect(orders.map((el) => el.textContent)).toEqual(["1", "2"]);

    const rows = screen.getAllByTestId("queued-send-row");
    // 纯附件消息不再显示「（无文字）」，而是展示图片缩略图与文件名芯片
    expect(rows[0]).not.toHaveTextContent("（无文字）");
    const imgChip = rows[0]!.querySelector('[data-testid="queued-send-media-chip"]');
    expect(imgChip).toHaveTextContent("design.png");
    const thumb = imgChip?.querySelector("img");
    expect(thumb).toHaveAttribute("src", "blob:preview-1");

    // 带正文的多附件消息同时展示正文和可见附件数量（忽略 hidden 附件）
    expect(rows[1]).toHaveTextContent("请对比这两份文档");
    const filesChip = rows[1]!.querySelector('[data-testid="queued-send-media-chip"]');
    expect(filesChip).toHaveTextContent("2 个附件");
  });

  test("没有删除回调时不画删除按钮", () => {
    const waiting = user({ id: "wait", text: "排队", status: "queued" });
    render(<QueuedSendList messages={[waiting]} onEdit={() => {}} onSendNow={() => {}} />);
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  test("活跃蜂群运行中时提供一键投递至当前蜂群，并在立即发送前弹出防误杀二次确认", async () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    const onSendNow = vi.fn();
    const onSteerToSwarm = vi.fn(async () => {});
    const waiting = user({ id: "wait-swarm", text: "请把单测覆盖率补到 90%", status: "queued" });

    render(
      <QueuedSendList
        messages={[waiting]}
        onEdit={onEdit}
        onDelete={onDelete}
        onSendNow={onSendNow}
        swarmActive
        onSteerToSwarm={onSteerToSwarm}
      />,
    );

    expect(screen.getByTestId("queued-send-billing-note")).toHaveTextContent("可一键投递至当前蜂群讨论板");
    const steerBtn = screen.getByTestId("queued-steer-to-swarm-btn");
    expect(steerBtn).toHaveTextContent("投递至当前蜂群");
    fireEvent.click(steerBtn);
    await waitFor(() => expect(onSteerToSwarm).toHaveBeenCalledWith(waiting));
    expect(onSendNow).not.toHaveBeenCalled();

    // 点击立即发送不会直接 abort 整场蜂群，而是先弹二次确认
    fireEvent.click(screen.getByRole("button", { name: "立即发送" }));
    expect(onSendNow).not.toHaveBeenCalled();
    expect(screen.getByTestId("queued-send-swarm-confirm")).toHaveTextContent("立即发送将中止当前整场蜂群协作");

    // 点击确认后才真正执行立即发送
    fireEvent.click(screen.getByTestId("queued-send-swarm-confirm-btn"));
    expect(onSendNow).toHaveBeenCalledWith(waiting);
  });

  test("对话流不渲染还在排队的用户消息", () => {
    render(
      <MessageList
        messages={[
          user({ id: "sent", text: "已经发出去", status: "sent" }),
          user({ id: "wait", text: "还在排队不要进对话", status: "queued" }),
        ]}
        sending
        cb={{}}
        onRespondPermission={() => {}}
      />,
    );
    expect(screen.getByText("已经发出去")).toBeInTheDocument();
    expect(screen.queryByText("还在排队不要进对话")).toBeNull();
    expect(screen.queryByRole("button", { name: "立即发送" })).toBeNull();
  });

  test("B11 载荷保真：带 _replyTo、独立 _modelText、_media、_imageEdit 或延迟正文 sidecar 的排队项隐藏转投蜂群入口", () => {
    const plain = user({ id: "q-plain", text: "普通纯文本纠偏", status: "queued" });
    const withReply = user({
      id: "q-reply",
      text: "针对这段回复补充",
      status: "queued",
      _replyTo: { messageId: "m-prev", role: "assistant", text: "上一段回复引用内容" },
    });
    const withDistinctModelText = user({
      id: "q-model-text",
      text: "短展示文案",
      _modelText: "短展示文案\n\n<attached_context>完整隐藏模型上下文</attached_context>",
      status: "queued",
    });
    const withMedia = user({
      id: "q-media",
      text: "请看这张架构图",
      status: "queued",
      _media: [{ kind: "image", url: "https://example.com/arch.png" }],
    });
    const withDeferred = user({
      id: "q-deferred",
      text: "超长占位摘要",
      status: "queued",
      _userPayloadDeferred: true,
    });

    expect(canSteerQueuedMessageToSwarm(plain)).toBe(true);
    expect(canSteerQueuedMessageToSwarm(withReply)).toBe(false);
    expect(canSteerQueuedMessageToSwarm(withDistinctModelText)).toBe(false);
    expect(canSteerQueuedMessageToSwarm(withMedia)).toBe(false);
    expect(canSteerQueuedMessageToSwarm(withDeferred)).toBe(false);

    render(
      <QueuedSendList
        messages={[withReply, withDistinctModelText, withMedia, withDeferred, plain]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onSendNow={vi.fn()}
        swarmActive
        onSteerToSwarm={vi.fn()}
      />,
    );

    const rows = screen.getAllByTestId("queued-send-row");
    expect(rows).toHaveLength(5);
    // 前 4 条非无损文本项均不展示「投递至当前蜂群」按钮；仅第 5 条纯文本项展示
    expect(rows[0]!.querySelector('[data-testid="queued-steer-to-swarm-btn"]')).toBeNull();
    expect(rows[1]!.querySelector('[data-testid="queued-steer-to-swarm-btn"]')).toBeNull();
    expect(rows[2]!.querySelector('[data-testid="queued-steer-to-swarm-btn"]')).toBeNull();
    expect(rows[3]!.querySelector('[data-testid="queued-steer-to-swarm-btn"]')).toBeNull();
    expect(rows[4]!.querySelector('[data-testid="queued-steer-to-swarm-btn"]')).not.toBeNull();

    // 带 _replyTo 的排队项点「立即发送」弹二次确认时，确认条内同样不提供有损「改投至当前蜂群」入口
    const sendNowButtons = screen.getAllByRole("button", { name: "立即发送" });
    fireEvent.click(sendNowButtons[0]!);
    expect(screen.getByTestId("queued-send-swarm-confirm")).toBeInTheDocument();
    expect(screen.queryByTestId("queued-send-swarm-redirect-btn")).toBeNull();
  });

  test("B11 原子所有权防双发：转投延迟回执跨越当前轮终态绝不触发发送泵双发，失败安全恢复且不偷跑计费轮", async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const deletedDispatches: string[] = [];
    const socket = new ChatSocket({
      getToken: () => "tok-test",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
      deletePendingDispatch: async (_sid, mid) => {
        deletedDispatches.push(mid);
      },
    });
    socket.ws = { readyState: 1 } as unknown as WebSocket;
    socket.relayReady = true;
    socket.safeWsSend = (raw: string) => {
      sentFrames.push(JSON.parse(raw) as Record<string, unknown>);
      return true;
    };

    const sessId = "sess-b11-race";
    const sess = socket.ensureSession(sessId, "main");
    // 模拟第 1 轮蜂群正在运行中
    socket.beginTurn(sess, "cmid-turn-1", "main");

    // 用户在第 1 轮运行期间追加两条排队消息：m-steer-ok 与 m-steer-fail
    await socket.sendMessage({ sessId, agentId: "main", text: "转投成功不双发" });
    await socket.sendMessage({ sessId, agentId: "main", text: "转投失败保留队列" });
    expect(sentFrames).toHaveLength(0);
    const queuedBefore = sess.messages.filter((m) => m.role === "user" && m.status === "queued");
    expect(queuedBefore).toHaveLength(2);
    const msgOk = queuedBefore[0]!;
    const msgFail = queuedBefore[1]!;

    // 1) 在发起异步 sendSwarmSteer 之前，同步原子认领 msgOk 与 msgFail
    const claimOk = socket.claimQueuedSteer(sessId, msgOk.id);
    const claimFail = socket.claimQueuedSteer(sessId, msgFail.id);
    expect(claimOk).not.toBeNull();
    expect(claimFail).not.toBeNull();
    expect(claimOk?.idempotencyKey).toBe(`steer-queued:${sessId}:${msgOk.id}`);
    // 重复认领同一条必须拒绝
    expect(socket.claimQueuedSteer(sessId, msgOk.id)).toBeNull();
    // 认领期间仍然保持 status==="queued"（不提前掉进对话流），且删除/修改/立即发送全部拒绝篡改
    expect(msgOk.status).toBe("queued");
    expect(socket.discardQueuedMessage(sessId, msgOk.id)).toBe(false);
    socket.sendQueuedNow(sessId, msgOk.id);
    expect(sentFrames).toHaveLength(0);

    // 2) 关键竞态：在 sendSwarmSteer HTTP 回执返回之前，第 1 轮到达终态（触发 clearSendingState -> kickDispatchPump）！
    socket.finishDispatch(sessId, "cmid-turn-1");
    socket.clearSendingState(sess);
    // 断言发送泵绝没有把已认领的 msgOk 或 msgFail 作为新回合发出！
    expect(sentFrames).toHaveLength(0);

    // 3) 迟到的 sendSwarmSteer 成功回执到达 -> commit 彻底移除 msgOk
    expect(claimOk!.commit()).toBe(true);
    expect(sess.messages.find((m) => m.id === msgOk.id)).toBeUndefined();
    expect(deletedDispatches).toContain(msgOk.id);
    expect(sentFrames).toHaveLength(0);

    // 4) 迟到的 sendSwarmSteer 失败回执到达（此时第 1 轮已结束）-> release 安全恢复回队列且置 _dispatchPaused=true，绝不静默偷跑新计费轮！
    expect(claimFail!.release()).toBe(true);
    const restored = sess.messages.find((m) => m.id === msgFail.id);
    expect(restored?.status).toBe("queued");
    expect(restored?._steerClaimed).toBeUndefined();
    expect(sess._dispatchPaused).toBe(true);
    expect(sentFrames).toHaveLength(0);

    // 用户看到失败提示后主动点击「立即发送」才真正作为下一轮发出
    socket.sendQueuedNow(sessId, msgFail.id);
    expect(sentFrames).toHaveLength(1);
    expect(sentFrames[0]?.clientMessageId).toBe(msgFail.id);
  });

  test("B11 sendSwarmSteer 透传确定性幂等键（Idempotency-Key 头与请求体字段）", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { createMemoryAuthSession } = await import("../../lib/authSession");
      const { sendSwarmSteer } = await import("../../lib/api/wave4Api");
      const auth = createMemoryAuthSession(() => {}, "jwt-b11-idem");
      const fetchSpy = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(headers.get("Idempotency-Key")).toBe("steer-queued:sess-1:cmid-99");
        expect(body.idempotencyKey).toBe("steer-queued:sess-1:cmid-99");
        expect(body.target).toBe("coordinator");
        expect(body.message).toBe("优先收敛边界测试");
        return new Response(
          JSON.stringify({
            ok: true,
            seq: 8,
            target: "coordinator",
            channel: "main",
            agent: "user:1",
            text: "@coordinator 优先收敛边界测试",
            mentions: ["coordinator"],
            time: "2026-11-30T04:20:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      globalThis.fetch = fetchSpy as typeof fetch;

      const res = await sendSwarmSteer(auth, "sess-1", {
        target: "coordinator",
        message: "优先收敛边界测试",
        idempotencyKey: "steer-queued:sess-1:cmid-99",
      });
      expect(res.seq).toBe(8);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("R2-10 (B11): 写板在途刷新页面或丢回执恢复后零自动普通 dispatch，再次点投递复用同一确定性 Idempotency-Key；明确 4xx 清除 _steerPendingKey 且保持暂停", async () => {
    const origFetch = globalThis.fetch;
    try {
      const { createMemoryAuthSession } = await import("../../lib/authSession");
      const { sendSwarmSteer } = await import("../../lib/api/wave4Api");
      const auth = createMemoryAuthSession(() => {}, "jwt-b11-r2");

      // 模拟持久化存储（SESSION_STORE + PENDING_DISPATCH_STORE）
      const persistedSessions = new Map<string, StoredSession>();
      const persistedDispatches = new Map<string, StoredPendingDispatch>();
      const sentBeforeReload: Array<Record<string, unknown>> = [];

      const makeTestSocket = (outFrames: Array<Record<string, unknown>>) => {
        const s = new ChatSocket({
          getToken: () => "tok-r2",
          getAuthEpoch: () => 1,
          silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
          onAuthExpired: () => {},
          persistSession: (sid) => {
            const snap = s.toStored(sid);
            if (snap) persistedSessions.set(sid, structuredClone(snap));
          },
          persistPendingDispatch: async (sid, item) => {
            persistedDispatches.set(`${sid}:${item.msgId}`, structuredClone(item));
          },
          deletePendingDispatch: async (sid, mid) => {
            persistedDispatches.delete(`${sid}:${mid}`);
          },
        });
        s.ws = { readyState: 1 } as unknown as WebSocket;
        s.relayReady = true;
        s.safeWsSend = (raw: string) => {
          outFrames.push(JSON.parse(raw) as Record<string, unknown>);
          return true;
        };
        return s;
      };

      const sessId = "sess-b11-reload";
      const sock1 = makeTestSocket(sentBeforeReload);
      const sess1 = sock1.ensureSession(sessId, "main");
      sock1.beginTurn(sess1, "cmid-turn-active", "main");

      // 用户在蜂群运行期间追加排队消息
      await sock1.sendMessage({ sessId, agentId: "main", text: "补充收敛 R2 负控单测" });
      const msg1 = sess1.messages.find((m) => m.role === "user" && m.status === "queued")!;
      expect(msg1).toBeDefined();
      const expectedKey = `steer-queued:${sessId}:${msg1.id}`;

      // 1) 发起第 1 次写板认领（假设服务端已成功写板落 #15，但回执尚未到达客户端时用户刷新页面！）
      const claim1 = sock1.claimQueuedSteer(sessId, msg1.id);
      expect(claim1?.idempotencyKey).toBe(expectedKey);
      // 断言 claim 阶段已立即将 _steerPendingKey 与 _dispatchPaused 落入持久层
      const storedSnap = persistedSessions.get(sessId)!;
      const storedPendingItem = persistedDispatches.get(`${sessId}:${msg1.id}`)!;
      expect(storedSnap._dispatchPaused).toBe(true);
      expect(storedSnap.messages.find((m) => m.id === msg1.id)?._steerPendingKey).toBe(expectedKey);
      expect(storedPendingItem._steerPendingKey).toBe(expectedKey);

      // 2) 模拟页面刷新（Hydrate 新 ChatSocket），且服务端原回合已结束、WS 已连通
      const sentAfterReload: Array<Record<string, unknown>> = [];
      const sock2 = makeTestSocket(sentAfterReload);
      sock2.loadStored({
        ...storedSnap,
        _sendingInFlight: false,
        _activeClientMessageId: undefined,
        _pendingDispatches: [storedPendingItem],
      });
      const sess2 = sock2.sessions.get(sessId)!;
      expect(sess2._dispatchPaused).toBe(true);
      const restoredMsg = sess2.messages.find((m) => m.id === msg1.id)!;
      expect(restoredMsg.status).toBe("queued");
      expect(restoredMsg._steerPendingKey).toBe(expectedKey);

      // 触发重连泵发、终态收尾清理，甚至新发另一条普通消息：带 _steerPendingKey 的条目绝不能被自动当作普通回合发出！
      sock2.kickDispatchPump();
      sock2.clearSendingState(sess2);
      expect(sentAfterReload).toHaveLength(0);

      // 3) 模拟第 1 次服务端已落 #15，刷新后用户再次点「投递至当前蜂群」：
      //    第一次重试遇网络瞬断（丢回执） -> release 保留 _steerPendingKey；第二次重试命中服务端按键去重返回同一 seq=15！
      const seenKeys: string[] = [];
      let attempt = 0;
      globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        seenKeys.push(String(headers.get("Idempotency-Key")));
        expect(body.idempotencyKey).toBe(expectedKey);
        if (attempt === 1) {
          throw new TypeError("network connection lost before receipt");
        }
        return new Response(
          JSON.stringify({
            ok: true,
            seq: 15,
            deduplicated: true,
            target: "coordinator",
            channel: "main",
            agent: "user:1",
            text: "@coordinator 补充收敛 R2 负控单测",
            mentions: ["coordinator"],
            time: "2026-11-30T05:55:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      // 刷新后首次点重试（遇断网丢回执）
      const retryClaim1 = sock2.claimQueuedSteer(sessId, msg1.id)!;
      expect(retryClaim1.idempotencyKey).toBe(expectedKey);
      let caughtNetErr: unknown;
      try {
        await sendSwarmSteer(auth, sessId, {
          target: "coordinator",
          message: retryClaim1.text,
          idempotencyKey: retryClaim1.idempotencyKey,
        });
      } catch (err) {
        caughtNetErr = err;
        expect(isDefiniteSteerRejectionError(err)).toBe(false);
        retryClaim1.release({ definitelyNotDelivered: isDefiniteSteerRejectionError(err) });
      }
      expect(caughtNetErr).toBeInstanceOf(TypeError);
      expect(sess2.messages.find((m) => m.id === msg1.id)?._steerPendingKey).toBe(expectedKey);
      expect(sess2._dispatchPaused).toBe(true);
      sock2.kickDispatchPump();
      expect(sentAfterReload).toHaveLength(0);

      // 用户再次点「投递至当前蜂群」-> 复用同一 expectedKey，命中服务端幂等回执 seq=15 并彻底清除持久化！
      const retryClaim2 = sock2.claimQueuedSteer(sessId, msg1.id)!;
      expect(retryClaim2.idempotencyKey).toBe(expectedKey);
      const receipt = await sendSwarmSteer(auth, sessId, {
        target: "coordinator",
        message: retryClaim2.text,
        idempotencyKey: retryClaim2.idempotencyKey,
      });
      expect(receipt.seq).toBe(15);
      expect(receipt.deduplicated).toBe(true);
      expect(seenKeys).toEqual([expectedKey, expectedKey]);
      expect(retryClaim2.commit()).toBe(true);
      expect(sess2.messages.find((m) => m.id === msg1.id)).toBeUndefined();
      expect(persistedDispatches.has(`${sessId}:${msg1.id}`)).toBe(false);
      expect(sentAfterReload).toHaveLength(0);

      // 4) 对照：明确未送达的 4xx 错误（如 400 参数错）-> 清除 _steerPendingKey 且保持 _dispatchPaused = true
      sock2.beginTurn(sess2, "cmid-turn-2", "main");
      await sock2.sendMessage({ sessId, agentId: "main", text: "测试明确 4xx 未送达" });
      const msg4xx = sess2.messages.find((m) => m.role === "user" && m.status === "queued")!;
      const claim4xx = sock2.claimQueuedSteer(sessId, msg4xx.id)!;
      const err400 = new ApiError({ status: 400, message: "invalid target" });
      expect(isDefiniteSteerRejectionError(err400)).toBe(true);
      expect(isDefiniteSteerRejectionError(new ApiError({ status: 408, message: "timeout" }))).toBe(false);
      expect(isDefiniteSteerRejectionError(new ApiError({ status: 502, message: "bad gateway" }))).toBe(false);
      expect(claim4xx.release({ definitelyNotDelivered: isDefiniteSteerRejectionError(err400) })).toBe(true);
      expect(sess2.messages.find((m) => m.id === msg4xx.id)?._steerPendingKey).toBeUndefined();
      expect(persistedDispatches.get(`${sessId}:${msg4xx.id}`)?._steerPendingKey).toBeUndefined();
      expect(sess2._dispatchPaused).toBe(true);
      sock2.finishDispatch(sessId, "cmid-turn-2");
      sock2.clearSendingState(sess2);
      expect(sentAfterReload).toHaveLength(0);

      // 5) Steward B2 + B6: (a) durable persist failure rolls back claim before HTTP write;
      //    (b) concurrent claims A & B with auto-send ON preserve pre-steer pause=false regardless of commit order (A->B or B->A) so C auto-dispatches!
      for (const order of ["AB", "BA"] as const) {
        const orderSent: Array<Record<string, unknown>> = [];
        let failPersist = true;
        const sockOrder = new ChatSocket({
          getToken: () => "tok-order",
          getAuthEpoch: () => 1,
          silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
          onAuthExpired: () => {},
          persistPendingDispatch: async () => {
            if (failPersist) throw new Error("IDB quota exceeded");
          },
          deletePendingDispatch: async () => {},
        });
        sockOrder.ws = { readyState: 1 } as unknown as WebSocket;
        sockOrder.relayReady = true;
        sockOrder.safeWsSend = (raw: string) => {
          orderSent.push(JSON.parse(raw) as Record<string, unknown>);
          return true;
        };
        const sid = `sess-order-${order}`;
        const so = sockOrder.ensureSession(sid, "main");
        sockOrder.beginTurn(so, "turn-running", "main");
        await sockOrder.sendMessage({ sessId: sid, agentId: "main", text: "A steer" });
        await sockOrder.sendMessage({ sessId: sid, agentId: "main", text: "B steer" });
        await sockOrder.sendMessage({ sessId: sid, agentId: "main", text: "C auto-turn" });
        const [mA, mB, mC] = so.messages.filter((m) => m.role === "user" && m.status === "queued");

        const failedClaim = sockOrder.claimQueuedSteer(sid, mA!.id)!;
        expect(await failedClaim.ensureDurable()).toBe(false);
        expect(so.messages.find((m) => m.id === mA!.id)?._steerPendingKey).toBeUndefined();
        expect(so._dispatchPaused).toBeFalsy();

        failPersist = false;
        const cA = sockOrder.claimQueuedSteer(sid, mA!.id)!;
        const cB = sockOrder.claimQueuedSteer(sid, mB!.id)!;
        expect(await cA.ensureDurable()).toBe(true);
        expect(await cB.ensureDurable()).toBe(true);
        sockOrder.finishDispatch(sid, "turn-running");
        sockOrder.clearSendingState(so);
        expect(orderSent).toHaveLength(0);

        if (order === "AB") {
          expect(cA.commit()).toBe(true);
          expect(orderSent).toHaveLength(0);
          expect(cB.commit()).toBe(true);
        } else {
          expect(cB.commit()).toBe(true);
          expect(orderSent).toHaveLength(0);
          expect(cA.commit()).toBe(true);
        }
        expect(so._dispatchPaused).toBe(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(orderSent.some((f) => f.clientMessageId === mC!.id)).toBe(true);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Steward R3: 登出重登后旧认领回调绝不污染新认领；SessionStore 已结算 steer 在旧会话快照未落盘时绝不复活", async () => {
    // ── Part 1: Stale claim callbacks across logout / re-login (`authEpoch` bump + re-hydrated session) ──
    let currentEpoch = 10;
    const deletedMsgIds: string[] = [];
    const persistedPending: string[] = [];
    const sock = new ChatSocket({
      getToken: () => `tok-epoch-${currentEpoch}`,
      getAuthEpoch: () => currentEpoch,
      silentRefresh: async () => ({ kind: "stale", epoch: currentEpoch }),
      onAuthExpired: () => {},
      persistPendingDispatch: async (sid, item) => {
        persistedPending.push(`${sid}:${item.msgId}:${item._steerPendingKey ?? "-"}`);
      },
      deletePendingDispatch: async (_sid, mid) => {
        deletedMsgIds.push(mid);
      },
    });
    sock.ws = { readyState: 1 } as unknown as WebSocket;
    sock.relayReady = true;
    sock.safeWsSend = () => true;

    const sessId = "sess-relogin-claim";
    const s1 = sock.ensureSession(sessId, "main");
    sock.beginTurn(s1, "cmid-active-1", "main");
    await sock.sendMessage({ sessId, agentId: "main", text: "跨登出重登保护的排队消息" });
    const mOrig = s1.messages.find((m) => m.role === "user" && m.status === "queued")!;
    const staleClaim = sock.claimQueuedSteer(sessId, mOrig.id)!;
    expect(await staleClaim.ensureDurable()).toBe(true);
    const snapBeforeLogout = structuredClone(sock.toStored(sessId)!);
    const pendingItemBeforeLogout: StoredPendingDispatch = {
      msgId: mOrig.id,
      enqueuedAt: mOrig.ts,
      _steerPendingKey: staleClaim.idempotencyKey,
      payload: {
        type: "inbound.message",
        idempotencyKey: `${mOrig.id}:0`,
        clientMessageId: mOrig.id,
        channel: "webchat",
        peer: { id: sessId, kind: "dm" },
        agentId: "main",
        content: { text: "跨登出重登保护的排队消息" },
        ts: mOrig.ts,
      },
    };

    // Simulate logout (`resetSessions` + `authEpoch` bump) -> re-login -> hydrate same session & re-claim same `msgId`!
    sock.resetSessions();
    currentEpoch = 11;
    sock.loadStored({
      ...snapBeforeLogout,
      _pendingDispatches: [pendingItemBeforeLogout],
    });
    const freshClaim = sock.claimQueuedSteer(sessId, mOrig.id)!;
    expect(await freshClaim.ensureDurable()).toBe(true);
    deletedMsgIds.length = 0;

    // Late HTTP callbacks from `staleClaim` MUST return `false` and leave `freshClaim` & message 100% untouched!
    expect(staleClaim.commit()).toBe(false);
    expect(staleClaim.release()).toBe(false);
    expect(deletedMsgIds).toHaveLength(0);
    expect(sock.sessions.get(sessId)?.messages.some((m) => m.id === mOrig.id)).toBe(true);

    // `freshClaim` remains the sole live owner: `release()` succeeds (`true`), and subsequent `commit()` succeeds!
    expect(freshClaim.release()).toBe(true);
    const freshClaim2 = sock.claimQueuedSteer(sessId, mOrig.id)!;
    expect(freshClaim2.commit()).toBe(true);
    expect(deletedMsgIds).toEqual([mOrig.id]);
    expect(sock.sessions.get(sessId)?.messages.some((m) => m.id === mOrig.id)).toBe(false);

    // ── Part 2: `SessionStore` crash window where `deletePendingDispatch` settled `msgId` into `settled_dispatches`,
    //            while `SESSION_STORE` still holds the stale pre-commit row with `_steerPendingKey` & `_dispatchPaused` ──
    const makeMiniIdb = (): IDBFactory => {
      const dbs = new Map<string, { version: number; stores: Map<string, Map<string, unknown>> }>();
      const fire = (target: Record<string, unknown>, name: string, arg?: unknown) => {
        const fn = target[`on${name}`];
        if (typeof fn === "function") (fn as (a?: unknown) => void).call(target, arg);
      };
      const mkReq = <T,>(run: () => T, done?: (err?: unknown) => void) => {
        const req: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
        queueMicrotask(() => {
          try {
            req.result = run();
            fire(req, "success");
            queueMicrotask(() => done?.());
          } catch (err) {
            req.error = err;
            fire(req, "error");
            queueMicrotask(() => done?.(err));
          }
        });
        return req;
      };
      const mkStore = (map: Map<string, unknown>, done?: (err?: unknown) => void) => ({
        get: (k: string) => mkReq(() => map.get(k), done),
        getAll: () => mkReq(() => [...map.values()], done),
        put: (v: unknown, k: string) => mkReq(() => void map.set(k, v), done),
        delete: (k: string) => mkReq(() => void map.delete(k), done),
        clear: () => mkReq(() => void map.clear(), done),
      });
      return {
        open(name: string, version?: number) {
          const req: Record<string, unknown> = { onupgradeneeded: null, onsuccess: null, onerror: null };
          if (!dbs.has(name)) dbs.set(name, { version: 0, stores: new Map() });
          const entry = dbs.get(name)!;
          const reqVer = version ?? (entry.version || 1);
          const upgrading = reqVer > entry.version;
          const db = {
            get version() { return entry.version; },
            objectStoreNames: { contains: (n: string) => entry.stores.has(n) },
            createObjectStore: (n: string) => {
              entry.stores.set(n, new Map());
              return mkStore(entry.stores.get(n)!);
            },
            transaction: () => {
              const tx: Record<string, unknown> = { oncomplete: null, onabort: null, onerror: null };
              let settled = false;
              const finish = (err?: unknown) => {
                if (settled) return;
                settled = true;
                if (err) {
                  tx.error = err;
                  fire(tx, "error");
                  fire(tx, "abort");
                } else {
                  queueMicrotask(() => fire(tx, "complete"));
                }
              };
              tx.objectStore = (sn: string) => mkStore(entry.stores.get(sn)!, finish);
              return tx;
            },
            close: () => {},
          };
          req.result = db;
          queueMicrotask(() => {
            if (upgrading) {
              fire(req, "upgradeneeded", { oldVersion: entry.version });
              entry.version = reqVer;
              setTimeout(() => fire(req, "success"), 0);
            } else {
              fire(req, "success");
            }
          });
          return req as unknown as IDBOpenDBRequest;
        },
      } as unknown as IDBFactory;
    };

    const idb = makeMiniIdb();
    const store = new SessionStore("user-r3-settled", idb);
    const crashSid = "sess-crash-after-settle";
    const settledMsgId = "cmid_settled_steer_001";
    const unsettledMsgId = "cmid_unsettled_steer_002";

    const staleSessionRow: StoredSession = {
      id: crashSid,
      agentId: "main",
      title: "中断恢复测试",
      createdAt: 100,
      lastAt: 200,
      _dispatchPaused: true,
      messages: [
        {
          id: settledMsgId,
          role: "user",
          text: "已完成转投且落入 settled_dispatches，但旧会话快照尚未刷新",
          ts: 150,
          status: "queued",
          _steerPendingKey: `steer-queued:${crashSid}:${settledMsgId}`,
        },
      ],
    };
    await store.putSessionDurably(staleSessionRow);
    await store.putPendingDispatch(crashSid, {
      msgId: settledMsgId,
      enqueuedAt: 150,
      _steerPendingKey: `steer-queued:${crashSid}:${settledMsgId}`,
      payload: {
        type: "inbound.message",
        idempotencyKey: `${settledMsgId}:0`,
        clientMessageId: settledMsgId,
        channel: "webchat",
        peer: { id: crashSid, kind: "dm" },
        agentId: "main",
        content: { text: "已完成转投且落入 settled_dispatches，但旧会话快照尚未刷新" },
        ts: 150,
      },
    });
    // Commit settles the dispatch journal (`pending_dispatches` -> `settled_dispatches`), then tab closes BEFORE `putSession`!
    await store.deletePendingDispatch(crashSid, settledMsgId);
    expect(await store.getPendingDispatches()).toHaveLength(0);

    const hydrated = await store.getAllForHydration();
    expect(hydrated).toHaveLength(1);
    const recoveredSock = new ChatSocket({
      getToken: () => "tok",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
    });
    recoveredSock.loadStored(hydrated[0]!);
    expect(recoveredSock.offlineQueue).toHaveLength(0);
    expect(recoveredSock.sessions.get(crashSid)?.messages).toHaveLength(0);
    expect(recoveredSock.sessions.get(crashSid)?._dispatchPaused).toBe(false);

    // Positive counterpart: when NO settled record exists for `unsettledMsgId`, stale session row STILL recovers safely!
    await store.putSessionDurably({
      ...staleSessionRow,
      id: "sess-unsettled-keep",
      messages: [
        {
          id: unsettledMsgId,
          role: "user",
          text: "尚未结算的在途转投",
          ts: 160,
          status: "queued",
          _steerPendingKey: `steer-queued:sess-unsettled-keep:${unsettledMsgId}`,
        },
      ],
    });
    const hydratedUnsettled = (await store.getAllForHydration()).find((s) => s.id === "sess-unsettled-keep")!;
    recoveredSock.loadStored(hydratedUnsettled);
    expect(recoveredSock.offlineQueue.some((i) => i.msgId === unsettledMsgId)).toBe(true);
    expect(recoveredSock.sessions.get("sess-unsettled-keep")?._dispatchPaused).toBe(true);
    store.close();
  });

  test("Steward R4: 双标签页共享 IndexedDB 事务互斥竞争（普通发送 + 蜂群转投合计严格发出 1 次），且 Stop 后迟到转投回执绝不偷跑后续排队消息", async () => {
    // ── Part 1: W3C-serialized shared IndexedDB across two hydrated `ChatSocket` instances (`tabA` & `tabB`) ──
    const createSerializedSharedIdb = (): IDBFactory => {
      const dbs = new Map<string, { version: number; stores: Map<string, Map<string, unknown>>; chain: Promise<void> }>();
      const fire = (target: Record<string, unknown>, name: string, arg?: unknown) => {
        const fn = target[`on${name}`];
        if (typeof fn === "function") (fn as (a?: unknown) => void).call(target, arg);
      };
      return {
        open(name: string, version?: number) {
          const req: Record<string, unknown> = { onupgradeneeded: null, onsuccess: null, onerror: null };
          if (!dbs.has(name)) dbs.set(name, { version: 0, stores: new Map(), chain: Promise.resolve() });
          const entry = dbs.get(name)!;
          const reqVer = version ?? (entry.version || 1);
          const upgrading = reqVer > entry.version;
          const makeRawStore = (map: Map<string, unknown>, onOpDone?: (err?: unknown) => void, registerOp?: () => void) => ({
            get: (k: string) => {
              registerOp?.();
              const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
              queueMicrotask(() => {
                r.result = map.get(k);
                fire(r, "success");
                onOpDone?.();
              });
              return r;
            },
            getAll: () => {
              registerOp?.();
              const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
              queueMicrotask(() => {
                r.result = [...map.values()];
                fire(r, "success");
                onOpDone?.();
              });
              return r;
            },
            put: (v: unknown, k: string) => {
              registerOp?.();
              const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
              queueMicrotask(() => {
                map.set(k, structuredClone(v));
                fire(r, "success");
                onOpDone?.();
              });
              return r;
            },
            delete: (k: string) => {
              registerOp?.();
              const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
              queueMicrotask(() => {
                map.delete(k);
                fire(r, "success");
                onOpDone?.();
              });
              return r;
            },
            clear: () => {
              registerOp?.();
              const r: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
              queueMicrotask(() => {
                map.clear();
                fire(r, "success");
                onOpDone?.();
              });
              return r;
            },
          });
          const db = {
            get version() { return entry.version; },
            objectStoreNames: { contains: (n: string) => entry.stores.has(n) },
            createObjectStore: (n: string) => {
              entry.stores.set(n, new Map());
              return makeRawStore(entry.stores.get(n)!);
            },
            transaction: (storeNames: string | readonly string[], mode: IDBTransactionMode = "readonly") => {
              const names = Array.isArray(storeNames) ? storeNames : [storeNames];
              for (const sn of names) {
                if (!entry.stores.has(String(sn))) throw new Error(`NotFoundError: ${String(sn)}`);
              }
              const tx: Record<string, unknown> = { oncomplete: null, onabort: null, onerror: null };
              let pendingOps = 0;
              let started = false;
              let finished = false;
              let releaseTx!: () => void;
              const prevChain = mode === "readwrite" ? entry.chain : Promise.resolve();
              if (mode === "readwrite") {
                entry.chain = prevChain.then(() => new Promise<void>((r) => { releaseTx = r; }));
              }
              const checkAutoCommit = () => {
                if (finished || !started || pendingOps > 0) return;
                queueMicrotask(() => {
                  if (finished || pendingOps > 0) return;
                  finished = true;
                  fire(tx, "complete");
                  releaseTx?.();
                });
              };
              const queuedOps: Array<() => void> = [];
              void prevChain.then(() => {
                started = true;
                for (const fn of queuedOps.splice(0)) fn();
                checkAutoCommit();
              });
              tx.objectStore = (sn: string) => {
                const map = entry.stores.get(sn)!;
                const base = makeRawStore(
                  map,
                  () => {
                    pendingOps -= 1;
                    checkAutoCommit();
                  },
                  () => {
                    pendingOps += 1;
                  },
                );
                const wrap = <Args extends unknown[], Ret>(fn: (...a: Args) => Ret) => (...args: Args): Ret => {
                  if (started) return fn(...args);
                  pendingOps += 1;
                  const proxyReq: Record<string, unknown> = { onsuccess: null, onerror: null, result: undefined };
                  queuedOps.push(() => {
                    const inner = fn(...args) as unknown as Record<string, unknown>;
                    pendingOps -= 1;
                    inner.onsuccess = () => {
                      proxyReq.result = inner.result;
                      fire(proxyReq, "success");
                    };
                  });
                  return proxyReq as unknown as Ret;
                };
                return {
                  get: wrap(base.get),
                  getAll: wrap(base.getAll),
                  put: wrap(base.put),
                  delete: wrap(base.delete),
                  clear: wrap(base.clear),
                };
              };
              return tx;
            },
            close: () => {},
          };
          req.result = db;
          queueMicrotask(() => {
            if (upgrading) {
              fire(req, "upgradeneeded", { oldVersion: entry.version });
              entry.version = reqVer;
              setTimeout(() => fire(req, "success"), 0);
            } else {
              fire(req, "success");
            }
          });
          return req as unknown as IDBOpenDBRequest;
        },
      } as unknown as IDBFactory;
    };

    const makeTabSocket = (
      store: SessionStore,
      wsSent: Array<Record<string, unknown>>,
      ready: boolean,
    ): ChatSocket => {
      const s: ChatSocket = new ChatSocket({
        getToken: () => "tok-multitab",
        getAuthEpoch: () => 1,
        silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
        onAuthExpired: () => {},
        persistSession: (sid): Promise<void> | undefined => {
          const snap = s.toStored(sid);
          if (snap) return store.putSession(snap);
          return undefined;
        },
        persistPendingDispatch: (sid, item) => store.putPendingDispatch(sid, item),
        claimPendingDispatch: (sid, item, opts) => store.claimPendingDispatch(sid, item, opts),
        deletePendingDispatch: (sid, mid, opts) => store.deletePendingDispatch(sid, mid, opts),
      });
      s.ws = { readyState: ready ? 1 : 0 } as unknown as WebSocket;
      s.relayReady = ready;
      s.safeWsSend = (raw: string) => {
        wsSent.push(JSON.parse(raw) as Record<string, unknown>);
        return true;
      };
      return s;
    };

    // Case 1A: Tab A claims steer FIRST -> Tab B's WS pump wakes up and tries to send same `msgId`!
    const sharedIdb1 = createSerializedSharedIdb();
    const seedStore1 = new SessionStore("u-multitab-1", sharedIdb1);
    const seedSock1 = makeTabSocket(seedStore1, [], false);
    seedSock1.ensureSession("sess-mt-1", "main");
    await seedSock1.sendMessage({ sessId: "sess-mt-1", agentId: "main", text: "跨标签页互斥消息 1" });
    const q1 = seedSock1.offlineQueue[0]!;
    await seedStore1.putSessionDurably(seedSock1.toStored("sess-mt-1")!);
    await seedStore1.putPendingDispatch("sess-mt-1", {
      msgId: q1.msgId,
      payload: q1.payload,
      enqueuedAt: q1.enqueuedAt,
    });
    const hydrated1A = (await new SessionStore("u-multitab-1", sharedIdb1).getAllForHydration())[0]!;
    const hydrated1B = structuredClone(hydrated1A);
    const targetMsgId1 = hydrated1A.messages[0]!.id;

    const wsFramesA1: Array<Record<string, unknown>> = [];
    const wsFramesB1: Array<Record<string, unknown>> = [];
    const storeA1 = new SessionStore("u-multitab-1", sharedIdb1);
    const storeB1 = new SessionStore("u-multitab-1", sharedIdb1);
    const tabA1 = makeTabSocket(storeA1, wsFramesA1, false);
    const tabB1 = makeTabSocket(storeB1, wsFramesB1, false);
    tabA1.loadStored(hydrated1A);
    tabB1.loadStored(hydrated1B);

    let httpSteerSent1 = 0;
    const claimA1 = tabA1.claimQueuedSteer("sess-mt-1", targetMsgId1)!;
    expect(await claimA1.ensureDurable()).toBe(true);
    // Now Tab B's WS connects and pumps its in-memory `offlineQueue`!
    tabB1.ws = { readyState: 1 } as unknown as WebSocket;
    tabB1.relayReady = true;
    tabB1.kickDispatchPump();
    await new Promise((r) => setTimeout(r, 20));
    expect(wsFramesB1).toHaveLength(0);
    // Tab A proceeds with HTTP steer & commits cleanly -> total deliveries across [WS, HTTP steer] === 1!
    httpSteerSent1 += 1;
    expect(claimA1.commit()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(wsFramesA1.length + wsFramesB1.length + httpSteerSent1).toBe(1);
    expect(await storeB1.getPendingDispatches()).toHaveLength(0);

    // Case 1B: Tab B's WS pump claims `"chat"` FIRST -> Tab A simultaneously tries `claimQueuedSteer`!
    const sharedIdb2 = createSerializedSharedIdb();
    const seedStore2 = new SessionStore("u-multitab-2", sharedIdb2);
    const seedSock2 = makeTabSocket(seedStore2, [], false);
    seedSock2.ensureSession("sess-mt-2", "main");
    await seedSock2.sendMessage({ sessId: "sess-mt-2", agentId: "main", text: "跨标签页互斥消息 2" });
    const q2 = seedSock2.offlineQueue[0]!;
    await seedStore2.putSessionDurably(seedSock2.toStored("sess-mt-2")!);
    await seedStore2.putPendingDispatch("sess-mt-2", {
      msgId: q2.msgId,
      payload: q2.payload,
      enqueuedAt: q2.enqueuedAt,
    });
    const hydrated2A = (await new SessionStore("u-multitab-2", sharedIdb2).getAllForHydration())[0]!;
    const hydrated2B = structuredClone(hydrated2A);
    const targetMsgId2 = hydrated2A.messages[0]!.id;

    const wsFramesA2: Array<Record<string, unknown>> = [];
    const wsFramesB2: Array<Record<string, unknown>> = [];
    const storeA2 = new SessionStore("u-multitab-2", sharedIdb2);
    const storeB2 = new SessionStore("u-multitab-2", sharedIdb2);
    const tabA2 = makeTabSocket(storeA2, wsFramesA2, false);
    const tabB2 = makeTabSocket(storeB2, wsFramesB2, true);
    tabA2.loadStored(hydrated2A);
    tabB2.loadStored(hydrated2B);

    let httpSteerSent2 = 0;
    const claimA2 = tabA2.claimQueuedSteer("sess-mt-2", targetMsgId2)!;
    // Tab B's `loadStored` already entered the serialized IDB `readwrite` tx for `"chat"` before `claimA2`!
    const durableOk2 = await claimA2.ensureDurable();
    await new Promise((r) => setTimeout(r, 20));
    if (durableOk2) httpSteerSent2 += 1;
    const inboundSent2 = [...wsFramesA2, ...wsFramesB2].filter((f) => f.type === "inbound.message");
    expect(inboundSent2.length + httpSteerSent2).toBe(1);
    expect(durableOk2).toBe(false);
    expect(inboundSent2).toHaveLength(1);

    // ── Part 2: Queue A & B during active swarm -> claim A -> click Stop -> settle Stop -> late `claimA.commit()` arrives ──
    const stopFrames: Array<Record<string, unknown>> = [];
    const stopSock = new ChatSocket({
      getToken: () => "tok-stop",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
      persistPendingDispatch: async () => {},
      deletePendingDispatch: async () => {},
      persistPendingControl: async () => {},
      deletePendingControl: async () => {},
    });
    stopSock.ws = { readyState: 1 } as unknown as WebSocket;
    stopSock.relayReady = true;
    stopSock.safeWsSend = (raw: string) => {
      stopFrames.push(JSON.parse(raw) as Record<string, unknown>);
      return true;
    };

    const stopSid = "sess-stop-vs-late-steer";
    const stopSess = stopSock.ensureSession(stopSid, "main");
    stopSock.beginTurn(stopSess, "cmid-swarm-turn", "main");
    await stopSock.sendMessage({ sessId: stopSid, agentId: "main", text: "A 投递到讨论板" });
    await stopSock.sendMessage({ sessId: stopSid, agentId: "main", text: "B 留在排队列表" });
    const [msgA, msgB] = stopSess.messages.filter((m) => m.role === "user" && m.status === "queued");

    const claimStopA = stopSock.claimQueuedSteer(stopSid, msgA!.id)!;
    expect(await claimStopA.ensureDurable()).toBe(true);

    // User clicks Stop while A's HTTP steer is still in-flight!
    stopSock.stopTurn(stopSid);
    const stopCtrl = stopSock.controlQueue.find((c) => c.sessId === stopSid && c.controlKind === "stop");
    if (stopCtrl) stopSock.settleControl(stopCtrl.controlId, "applied");
    else {
      stopSock.finishDispatch(stopSid, "cmid-swarm-turn");
      stopSock.clearSendingState(stopSess);
    }
    expect(stopSess._dispatchPaused).toBe(true);
    expect(stopSess.messages.find((m) => m.id === msgB!.id)?.status).toBe("queued");

    // Late steer success receipt for A arrives -> MUST NOT clear Stop's `_dispatchPaused`, and B MUST send 0 WS frames!
    expect(claimStopA.commit()).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(stopSess._dispatchPaused).toBe(true);
    expect(stopSess.messages.find((m) => m.id === msgB!.id)?.status).toBe("queued");
    const ordinaryInboundForB = stopFrames.filter(
      (f) => f.type === "inbound.message" && f.clientMessageId === msgB!.id,
    );
    expect(ordinaryInboundForB).toHaveLength(0);

    // ── Part 3 (R5-B1): Tab A exits (`storeA.close()`) AFTER durable claim commits & BEFORE network send ->
    //                     Tab B atomically takes over while preserving original channel & idempotencyKey
    //                     (while still blocking Tab B when Tab A is alive)! ──
    const takeoverIdb = createSerializedSharedIdb();
    const chatStoreA = new SessionStore("u-takeover-chat", takeoverIdb, { leaseTtlMs: 5_000 });
    const chatStoreB = new SessionStore("u-takeover-chat", takeoverIdb, { leaseTtlMs: 5_000 });
    const origChatItem: StoredPendingDispatch = {
      msgId: "cmid_takeover_chat_1",
      enqueuedAt: 500,
      payload: {
        type: "inbound.message",
        idempotencyKey: "cmid_takeover_chat_1:0",
        clientMessageId: "cmid_takeover_chat_1",
        channel: "webchat",
        peer: { id: "sess-takeover-chat", kind: "dm" },
        agentId: "main",
        content: { text: "Tab A 崩溃前认领的普通发送" },
        ts: 500,
      },
    };
    await chatStoreA.putPendingDispatch("sess-takeover-chat", origChatItem);
    expect(
      (await chatStoreA.claimPendingDispatch("sess-takeover-chat", origChatItem, {
        channel: "chat",
        claimToken: "chat:tokA",
      })).status,
    ).toBe("acquired");
    // While Tab A is still open/alive, Tab B MUST be blocked!
    expect(
      (await chatStoreB.claimPendingDispatch("sess-takeover-chat", origChatItem, {
        channel: "chat",
        claimToken: "chat:tokB1",
      })).status,
    ).toBe("conflict_other_channel");
    // Tab A closes before network send -> Tab B hydrates and atomically takes over on the same `"chat"` channel & idempotencyKey!
    chatStoreA.close();
    await new Promise((r) => setTimeout(r, 15));
    const tabBChatFrames: Array<Record<string, unknown>> = [];
    const tabBChatSock = makeTabSocket(chatStoreB, tabBChatFrames, true);
    const hydratedTakeoverChat = await chatStoreB.getAllForHydration();
    expect(hydratedTakeoverChat).toHaveLength(1);
    tabBChatSock.loadStored(hydratedTakeoverChat[0]!);
    await new Promise((r) => setTimeout(r, 25));
    expect(tabBChatFrames).toHaveLength(1);
    expect(tabBChatFrames[0]?.idempotencyKey).toBe("cmid_takeover_chat_1:0");
    chatStoreB.close();

    // Steer channel takeover after Tab A closes:
    const steerStoreA = new SessionStore("u-takeover-steer", takeoverIdb, { leaseTtlMs: 5_000 });
    const steerStoreB = new SessionStore("u-takeover-steer", takeoverIdb, { leaseTtlMs: 5_000 });
    const steerSockA = makeTabSocket(steerStoreA, [], false);
    steerSockA.ensureSession("sess-takeover-steer", "main");
    await steerSockA.sendMessage({ sessId: "sess-takeover-steer", agentId: "main", text: "Tab A 崩溃前认领的转投" });
    const qSteer = steerSockA.offlineQueue[0]!;
    await steerStoreA.putSessionDurably(steerSockA.toStored("sess-takeover-steer")!);
    await steerStoreA.putPendingDispatch("sess-takeover-steer", {
      msgId: qSteer.msgId,
      payload: qSteer.payload,
      enqueuedAt: qSteer.enqueuedAt,
    });
    const claimSteerA = steerSockA.claimQueuedSteer("sess-takeover-steer", qSteer.msgId)!;
    expect(await claimSteerA.ensureDurable()).toBe(true);
    // While Tab A is alive, Tab B cannot steal `"steer"` OR `"chat"`!
    expect(
      (await steerStoreB.claimPendingDispatch("sess-takeover-steer", { msgId: qSteer.msgId, payload: qSteer.payload, enqueuedAt: qSteer.enqueuedAt }, {
        channel: "steer",
        claimToken: "steer:tokB-blocked",
      })).status,
    ).toBe("conflict_other_channel");
    // Tab A closes before HTTP steer -> Tab B hydrates (stays paused, 0 auto-chat!) and can take over `"steer"` with identical `idempotencyKey`!
    steerStoreA.close();
    await new Promise((r) => setTimeout(r, 15));
    const tabBSteerWsFrames: Array<Record<string, unknown>> = [];
    const steerSockB = makeTabSocket(steerStoreB, tabBSteerWsFrames, true);
    const hydratedSteerB = (await steerStoreB.getAllForHydration())[0]!;
    steerSockB.loadStored(hydratedSteerB);
    await new Promise((r) => setTimeout(r, 20));
    expect(tabBSteerWsFrames).toHaveLength(0);
    const claimSteerB = steerSockB.claimQueuedSteer("sess-takeover-steer", qSteer.msgId)!;
    expect(await claimSteerB.ensureDurable()).toBe(true);
    expect(claimSteerB.idempotencyKey).toBe(claimSteerA.idempotencyKey);
    steerStoreB.close();

    // ── Part 4 (R5-B2): Attempt 1 board write succeeded & lost receipt -> Attempt 2 returns 404 (`definitelyNotDelivered`) ->
    //                     `release()` MUST preserve `_steerPendingKey` so ordinary chat never auto-resends! ──
    const retry404Frames: Array<Record<string, unknown>> = [];
    const retry404Sock = new ChatSocket({
      getToken: () => "tok-404",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
      persistPendingDispatch: async () => {},
      deletePendingDispatch: async () => {},
    });
    retry404Sock.ws = { readyState: 1 } as unknown as WebSocket;
    retry404Sock.relayReady = true;
    retry404Sock.safeWsSend = (raw: string) => {
      retry404Frames.push(JSON.parse(raw) as Record<string, unknown>);
      return true;
    };
    const r404Sid = "sess-ambiguous-then-404";
    const r404Sess = retry404Sock.ensureSession(r404Sid, "main");
    retry404Sock.beginTurn(r404Sess, "cmid-turn-r5", "main");
    await retry404Sock.sendMessage({ sessId: r404Sid, agentId: "main", text: "首轮已写板丢回执、次轮目标结束返 404" });
    const m404 = r404Sess.messages.find((m) => m.role === "user" && m.status === "queued")!;

    // Attempt 1: Ambiguous network error after board write
    const attempt1 = retry404Sock.claimQueuedSteer(r404Sid, m404.id)!;
    expect(await attempt1.ensureDurable()).toBe(true);
    expect(attempt1.release({ definitelyNotDelivered: false })).toBe(true);
    expect(r404Sess.messages.find((m) => m.id === m404.id)?._steerPendingKey).toBe(attempt1.idempotencyKey);

    // Attempt 2: Target ended, server returns 404 (`definitelyNotDelivered: true` for Attempt 2 ONLY)
    const attempt2 = retry404Sock.claimQueuedSteer(r404Sid, m404.id)!;
    expect(await attempt2.ensureDurable()).toBe(true);
    const err404 = new ApiError({ status: 404, message: "swarm ended" });
    expect(isDefiniteSteerRejectionError(err404)).toBe(true);
    expect(attempt2.release({ definitelyNotDelivered: true })).toBe(true);

    // MUST still preserve `_steerPendingKey` from Attempt 1 and never auto-send over ordinary chat!
    expect(r404Sess.messages.find((m) => m.id === m404.id)?._steerPendingKey).toBe(attempt1.idempotencyKey);
    expect(r404Sess._dispatchPaused).toBe(true);
    retry404Sock.finishDispatch(r404Sid, "cmid-turn-r5");
    retry404Sock.clearSendingState(r404Sess);
    retry404Sock.kickDispatchPump();
    await new Promise((r) => setTimeout(r, 20));
    expect(retry404Frames).toHaveLength(0);

    // ── Part 5 (R6-B1): Attempt 0 settled in `SETTLED_DISPATCH_STORE` -> non-terminal turn error ->
    //                     explicit `retryMessage` on SAME `msgId` (`attempt = 1`) MUST send once and preserve user row! ──
    const retryIdb = createSerializedSharedIdb();
    const retryStore = new SessionStore("u-retry-attempt1", retryIdb);
    const retryWsFrames: Array<Record<string, unknown>> = [];
    const retrySock = makeTabSocket(retryStore, retryWsFrames, true);
    const retrySess = retrySock.ensureSession("sess-retry-r6", "main");
    await retrySock.sendMessage({ sessId: "sess-retry-r6", agentId: "main", text: "失败后显式重试同 msgId" });
    await new Promise((r) => setTimeout(r, 25));
    expect(retryWsFrames).toHaveLength(1);
    const retryMsgId = retrySess.messages[0]!.id;
    expect(retryWsFrames[0]!.idempotencyKey).toBe(`web:${retryMsgId}:0`);

    // Admit & settle attempt 0 into `SETTLED_DISPATCH_STORE`, then transition turn to non-terminal error
    retrySock.confirmDispatchAdmission("sess-retry-r6", retryMsgId, true);
    retrySock.finishDispatch("sess-retry-r6", retryMsgId);
    retrySock.clearSendingState(retrySess);
    await new Promise((r) => setTimeout(r, 25));
    const userRowAfterErr = retrySess.messages.find((m) => m.id === retryMsgId)!;
    userRowAfterErr.status = "error";

    // Stale replay of attempt 0 from another tab MUST still be blocked as `conflict_settled`!
    const staleAttempt0Res = await new SessionStore("u-retry-attempt1", retryIdb).claimPendingDispatch(
      "sess-retry-r6",
      {
        msgId: retryMsgId,
        payload: retryWsFrames[0] as unknown as Parameters<SessionStore["putPendingDispatch"]>[1]["payload"],
        enqueuedAt: Date.now(),
      },
      { channel: "chat", claimToken: "chat:stale-attempt-0" },
    );
    expect(staleAttempt0Res.status).toBe("conflict_settled");

    // User clicks explicit Retry (`attempt = 1` on same `msgId`) -> MUST acquire claim, send 1 WS frame, and keep user row!
    await retrySock.retryMessage({ sessId: "sess-retry-r6", msgId: retryMsgId, agentId: "main" });
    await new Promise((r) => setTimeout(r, 25));
    expect(retryWsFrames).toHaveLength(2);
    expect(retryWsFrames[1]!.idempotencyKey).toBe(`web:${retryMsgId}:1`);
    const preservedRow = retrySess.messages.find((m) => m.id === retryMsgId);
    expect(preservedRow).toBeDefined();
    expect(preservedRow?._sendAttempt).toBe(1);
    retryStore.close();

    // ── Part 6 (R6-B2): Tab A holds `steer` claim while Tab B's `claimPendingDispatch` transaction rejects ->
    //                     Tab B MUST send 0 WS frames, release local slot, and restore `queued` state! ──
    const txFailIdb = createSerializedSharedIdb();
    const storeHoldA = new SessionStore("u-txfail-r6", txFailIdb);
    const seedHoldSock = makeTabSocket(storeHoldA, [], false);
    seedHoldSock.ensureSession("sess-txfail", "main");
    await seedHoldSock.sendMessage({ sessId: "sess-txfail", agentId: "main", text: "认领事务失败禁双发" });
    const qHold = seedHoldSock.offlineQueue[0]!;
    await storeHoldA.putSessionDurably(seedHoldSock.toStored("sess-txfail")!);
    await storeHoldA.putPendingDispatch("sess-txfail", {
      msgId: qHold.msgId,
      payload: qHold.payload,
      enqueuedAt: qHold.enqueuedAt,
    });
    const hydratedHold = (await new SessionStore("u-txfail-r6", txFailIdb).getAllForHydration())[0]!;
    const sockHoldA = makeTabSocket(storeHoldA, [], false);
    sockHoldA.loadStored(structuredClone(hydratedHold));
    const steerClaimOnA = sockHoldA.claimQueuedSteer("sess-txfail", qHold.msgId)!;
    expect(await steerClaimOnA.ensureDurable()).toBe(true);

    const txFailWsB: Array<Record<string, unknown>> = [];
    const sockFailB = new ChatSocket({
      getToken: () => "tok-txfail",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
      claimPendingDispatch: async () => {
        throw new Error("Simulated IndexedDB QuotaExceeded / AbortError");
      },
    });
    sockFailB.loadStored(structuredClone(hydratedHold));
    sockFailB.ws = { readyState: 1 } as unknown as WebSocket;
    sockFailB.relayReady = true;
    sockFailB.safeWsSend = (raw: string) => {
      txFailWsB.push(JSON.parse(raw) as Record<string, unknown>);
      return true;
    };
    sockFailB.kickDispatchPump();
    await new Promise((r) => setTimeout(r, 25));
    expect(txFailWsB).toHaveLength(0);
    expect(sockFailB.dispatchSlots.has("sess-txfail")).toBe(false);
    expect(sockFailB.offlineQueue[0]?.state).toBe("queued");
    expect(sockFailB.sessions.get("sess-txfail")?.messages[0]?.status).toBe("queued");
    storeHoldA.close();

    // ── Part 7 (R7-B2): Out-of-order cross-tab ACK -> Tab A persists `attempt = 1` BEFORE Tab B processes late ACK of `attempt = 0` ->
    //                     reload BEFORE `attempt = 1` admission MUST preserve and recover `attempt = 1`! ──
    const oooIdb = createSerializedSharedIdb();
    const oooStoreA = new SessionStore("u-ooo-ack-r7", oooIdb);
    const oooStoreB = new SessionStore("u-ooo-ack-r7", oooIdb);
    const oooFramesA: Array<Record<string, unknown>> = [];
    const oooFramesB: Array<Record<string, unknown>> = [];
    const oooSockB = makeTabSocket(oooStoreB, oooFramesB, true);
    const oooSessB = oooSockB.ensureSession("sess-ooo-r7", "main");
    await oooSockB.sendMessage({ sessId: "sess-ooo-r7", agentId: "main", text: "跨标签页乱序回执保重试" });
    await new Promise((r) => setTimeout(r, 25));
    expect(oooFramesB).toHaveLength(1);
    const oooMsgId = oooSessB.messages[0]!.id;
    expect(oooFramesB[0]!.idempotencyKey).toBe(`web:${oooMsgId}:0`);

    // Hydrate Tab A from shared IDB, transition Tab A's copy to error, and trigger explicit Retry (`attempt = 1`) on Tab A
    // (with WS offline on Tab A after `claimPendingDispatch` commits `attempt = 1` into `PENDING_DISPATCH_STORE`!)
    await oooStoreB.putSessionDurably(oooSockB.toStored("sess-ooo-r7")!);
    const oooHydratedA = (await oooStoreA.getAllForHydration())[0]!;
    const oooSockA = makeTabSocket(oooStoreA, oooFramesA, true);
    oooSockA.loadStored(oooHydratedA);
    //Intercept WS send on Tab A so `attempt = 1` commits its claim to IDB without completing server admission yet
    oooSockA.safeWsSend = (raw: string) => {
      oooFramesA.push(JSON.parse(raw) as Record<string, unknown>);
      return false;
    };
    const oooRowA = oooSockA.sessions.get("sess-ooo-r7")!.messages.find((m) => m.id === oooMsgId)!;
    oooSockA.clearSendingState(oooSockA.sessions.get("sess-ooo-r7")!);
    oooRowA.status = "error";
    await oooSockA.retryMessage({ sessId: "sess-ooo-r7", msgId: oooMsgId, agentId: "main" });
    await new Promise((r) => setTimeout(r, 25));
    await oooStoreA.putSessionDurably(oooSockA.toStored("sess-ooo-r7")!);

    // NOW Tab B receives a LATE ACK + finish for `attempt = 0` (`web:<id>:0`)!
    oooSockB.confirmDispatchAdmission("sess-ooo-r7", oooMsgId, true);
    oooSockB.finishDispatch("sess-ooo-r7", oooMsgId);
    await new Promise((r) => setTimeout(r, 25));

    // Reload into fresh Tab C -> `attempt = 1` MUST still be in `PENDING_DISPATCH_STORE` and send once!
    oooStoreA.close();
    oooStoreB.close();
    await new Promise((r) => setTimeout(r, 15));
    const oooStoreC = new SessionStore("u-ooo-ack-r7", oooIdb);
    const pendingAfterLateAck = await oooStoreC.getPendingDispatches();
    expect(pendingAfterLateAck).toHaveLength(1);
    expect(pendingAfterLateAck[0]?.payload.idempotencyKey).toBe(`web:${oooMsgId}:1`);
    const oooFramesC: Array<Record<string, unknown>> = [];
    const oooSockC = makeTabSocket(oooStoreC, oooFramesC, true);
    const oooHydratedC = (await oooStoreC.getAllForHydration())[0]!;
    oooSockC.loadStored(oooHydratedC);
    await new Promise((r) => setTimeout(r, 30));
    expect(oooFramesC).toHaveLength(1);
    expect(oooFramesC[0]!.idempotencyKey).toBe(`web:${oooMsgId}:1`);
    oooStoreC.close();

    // ── Part 8 (R7-B3): Unpaused session has 2 queued items -> 1st item's `claimQueuedSteer` hits `conflict_settled` ->
    //                     1st item is pruned, `_dispatchPaused` restores to `false`, and 2nd item auto-sends ONCE! ──
    const twoQueueIdb = createSerializedSharedIdb();
    const twoStoreA = new SessionStore("u-two-queue-r7", twoQueueIdb);
    const twoFramesA: Array<Record<string, unknown>> = [];
    const twoSockA = makeTabSocket(twoStoreA, twoFramesA, false);
    const twoSessA = twoSockA.ensureSession("sess-two-r7", "main");
    await twoSockA.sendMessage({ sessId: "sess-two-r7", agentId: "main", text: "第一条已被他处结算" });
    await twoSockA.sendMessage({ sessId: "sess-two-r7", agentId: "main", text: "第二条应自动恢复发送" });
    const [firstQueued, secondQueued] = twoSockA.offlineQueue;
    expect(twoSessA._dispatchPaused).toBe(false);

    // Tab B already terminally settled `firstQueued` in shared IDB
    const twoStoreB = new SessionStore("u-two-queue-r7", twoQueueIdb);
    await twoStoreB.deletePendingDispatch("sess-two-r7", firstQueued!.msgId, { terminal: true });

    // Bring Tab A's WS online AFTER claiming `firstQueued` for steer (while session is idle & originally unpaused!)
    const conflictedSteer = twoSockA.claimQueuedSteer("sess-two-r7", firstQueued!.msgId)!;
    twoSockA.ws = { readyState: 1 } as unknown as WebSocket;
    twoSockA.relayReady = true;
    expect(await conflictedSteer.ensureDurable()).toBe(false);
    await new Promise((r) => setTimeout(r, 30));

    expect(twoSessA._dispatchPaused).toBe(false);
    expect(twoSessA.messages.some((m) => m.id === firstQueued!.msgId)).toBe(false);
    expect(twoFramesA).toHaveLength(1);
    expect(twoFramesA[0]!.clientMessageId).toBe(secondQueued!.msgId);
    twoStoreA.close();
    twoStoreB.close();

    // ── Part 9 (R8-B1): Production `claimPendingDispatch` when IndexedDB/store is unavailable ->
    //                     brand-new local message degrades online and sends ONCE with exact `msgId` & `idempotencyKey`! ──
    const noIdbFrames: Array<Record<string, unknown>> = [];
    const noIdbSock = new ChatSocket({
      getToken: () => "tok-noidb",
      getAuthEpoch: () => 1,
      silentRefresh: async () => ({ kind: "stale", epoch: 1 }),
      onAuthExpired: () => {},
      claimPendingDispatch: async () => {
        throw new Error("session store unavailable");
      },
    });
    noIdbSock.ws = { readyState: 1 } as unknown as WebSocket;
    noIdbSock.relayReady = true;
    noIdbSock.safeWsSend = (raw: string) => {
      noIdbFrames.push(JSON.parse(raw) as Record<string, unknown>);
      return true;
    };
    const noIdbSess = noIdbSock.ensureSession("sess-noidb-r8", "main");
    await noIdbSock.sendMessage({ sessId: "sess-noidb-r8", agentId: "main", text: "存储不可用时新消息在线降级发送" });
    await new Promise((r) => setTimeout(r, 25));
    const localNewMsgId = noIdbSess.messages[0]!.id;
    expect(noIdbFrames).toHaveLength(1);
    expect(noIdbFrames[0]!.clientMessageId).toBe(localNewMsgId);
    expect(noIdbFrames[0]!.idempotencyKey).toBe(`web:${localNewMsgId}:0`);

    // ── Part 10 (R8-B2): Tab B persisted `attempt = 1` then closed; Tab A still holds `attempt = 0` locally ->
    //                      when Tab A takes over, persisted record AND wire frame MUST both carry `:1`! ──
    const takeoverAttemptIdb = createSerializedSharedIdb();
    const taStoreA = new SessionStore("u-takeover-attempt-r8", takeoverAttemptIdb, { leaseTtlMs: 2_000 });
    const taStoreB = new SessionStore("u-takeover-attempt-r8", takeoverAttemptIdb, { leaseTtlMs: 2_000 });
    const taSeedSock = makeTabSocket(taStoreA, [], false);
    taSeedSock.ensureSession("sess-ta-r8", "main");
    await taSeedSock.sendMessage({ sessId: "sess-ta-r8", agentId: "main", text: "接管较新重试 attempt" });
    const qTa0 = taSeedSock.offlineQueue[0]!;
    await taStoreA.putSessionDurably(taSeedSock.toStored("sess-ta-r8")!);
    await taStoreA.putPendingDispatch("sess-ta-r8", {
      msgId: qTa0.msgId,
      payload: qTa0.payload,
      enqueuedAt: qTa0.enqueuedAt,
    });
    const taHydratedA = (await new SessionStore("u-takeover-attempt-r8", takeoverAttemptIdb).getAllForHydration())[0]!;

    // Tab A loads `attempt = 0` (`web:<id>:0`) while offline
    const taFramesA: Array<Record<string, unknown>> = [];
    const taSockA = makeTabSocket(taStoreA, taFramesA, false);
    taSockA.loadStored(structuredClone(taHydratedA));

    // Tab B claims & persists `attempt = 1` (`web:<id>:1`) into shared IDB, then closes!
    const attempt1Payload = {
      ...structuredClone(qTa0.payload),
      idempotencyKey: `web:${qTa0.msgId}:1`,
      ts: qTa0.enqueuedAt + 50,
    };
    const claimB1 = await taStoreB.claimPendingDispatch(
      "sess-ta-r8",
      { msgId: qTa0.msgId, payload: attempt1Payload, enqueuedAt: attempt1Payload.ts },
      { channel: "chat", claimToken: "chat:tabB-attempt-1" },
    );
    expect(claimB1.status).toBe("acquired");
    taStoreB.close();
    await new Promise((r) => setTimeout(r, 15));

    // Tab A comes online and takes over -> BOTH wire frame AND IDB record MUST have `:1`!
    taSockA.ws = { readyState: 1 } as unknown as WebSocket;
    taSockA.relayReady = true;
    taSockA.kickDispatchPump();
    await new Promise((r) => setTimeout(r, 30));
    expect(taFramesA).toHaveLength(1);
    const persistedAfterTakeover = await new SessionStore("u-takeover-attempt-r8", takeoverAttemptIdb).getPendingDispatches();
    expect(persistedAfterTakeover).toHaveLength(1);
    expect(taFramesA[0]!.idempotencyKey).toBe(`web:${qTa0.msgId}:1`);
    expect(persistedAfterTakeover[0]!.payload.idempotencyKey).toBe(taFramesA[0]!.idempotencyKey);
    taStoreA.close();

    // ── Part 11 (R9-B1): Tab A acquires steer -> Tab A lease expires -> Tab B takes over steer ->
    //                      Tab A late `release({ definitelyNotDelivered: true })` MUST NOT overwrite Tab B's steer claim,
    //                      so Tab C ordinary chat claim continues to receive `conflict_other_channel`! ──
    const r9SteerIdb = createSerializedSharedIdb();
    let fakeClock = 100_000;
    const r9StoreA = new SessionStore("u-r9-steer-release", r9SteerIdb, { leaseTtlMs: 500, now: () => fakeClock });
    const r9StoreB = new SessionStore("u-r9-steer-release", r9SteerIdb, { leaseTtlMs: 500, now: () => fakeClock });
    const r9StoreC = new SessionStore("u-r9-steer-release", r9SteerIdb, { leaseTtlMs: 500, now: () => fakeClock });
    const r9SeedSock = makeTabSocket(r9StoreA, [], false);
    r9SeedSock.ensureSession("sess-r9-rel", "main");
    await r9SeedSock.sendMessage({ sessId: "sess-r9-rel", agentId: "main", text: "防过期标签页迟到释放覆盖接管者" });
    const qR9 = r9SeedSock.offlineQueue[0]!;
    await r9StoreA.putSessionDurably(r9SeedSock.toStored("sess-r9-rel")!);
    await r9StoreA.putPendingDispatch("sess-r9-rel", {
      msgId: qR9.msgId,
      payload: qR9.payload,
      enqueuedAt: qR9.enqueuedAt,
    });
    const r9Hydrated = (await new SessionStore("u-r9-steer-release", r9SteerIdb, { now: () => fakeClock }).getAllForHydration())[0]!;

    const r9SockA = makeTabSocket(r9StoreA, [], false);
    const r9SockB = makeTabSocket(r9StoreB, [], false);
    r9SockA.loadStored(structuredClone(r9Hydrated));
    r9SockB.loadStored(structuredClone(r9Hydrated));

    // 1) Tab A acquires steer claim at t = 100_000
    const r9ClaimA = r9SockA.claimQueuedSteer("sess-r9-rel", qR9.msgId)!;
    expect(await r9ClaimA.ensureDurable()).toBe(true);

    // 2) Advance clock past Tab A's 500ms lease TTL (t = 101_000) -> Tab B takes over steer!
    fakeClock = 101_000;
    const r9ClaimB = r9SockB.claimQueuedSteer("sess-r9-rel", qR9.msgId)!;
    expect(await r9ClaimB.ensureDurable()).toBe(true);

    // 3) Tab C tries ordinary chat claim -> MUST get `conflict_other_channel`
    const cBeforeLateRelease = await r9StoreC.claimPendingDispatch(
      "sess-r9-rel",
      { msgId: qR9.msgId, payload: qR9.payload, enqueuedAt: qR9.enqueuedAt },
      { channel: "chat", claimToken: "chat:tabC-probe-1" },
    );
    expect(cBeforeLateRelease.status).toBe("conflict_other_channel");

    // 4) Tab A's stale HTTP request returns definite 400 -> Tab A calls `release({ definitelyNotDelivered: true })`!
    expect(r9ClaimA.release({ definitelyNotDelivered: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 25));

    // 5) Tab C tries ordinary chat claim AGAIN -> MUST STILL be rejected (`conflict_other_channel`) while Tab B owns steer!
    const cAfterLateRelease = await r9StoreC.claimPendingDispatch(
      "sess-r9-rel",
      { msgId: qR9.msgId, payload: qR9.payload, enqueuedAt: qR9.enqueuedAt },
      { channel: "chat", claimToken: "chat:tabC-probe-2" },
    );
    expect(cAfterLateRelease.status).toBe("conflict_other_channel");

    // 6) R10-B2: Tab B (hydrated before Tab A's steer, so its local snapshot had NO `_steerPendingKey`!)
    //    must inherit Tab A's authoritative `idempotencyKey` AND prior-attempt status from IDB; when Tab B's
    //    HTTP retry encounters a 404 (`definitelyNotDelivered: true`), `r9ClaimB.release(...)` MUST NOT clear
    //    Tab A's prior unconfirmed `_steerPendingKey`, keeping Tab C's chat claim blocked!
    expect(r9ClaimB.idempotencyKey).toBe(r9ClaimA.idempotencyKey);
    expect(r9ClaimB.release({ definitelyNotDelivered: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 25));
    const cAfterTabB404 = await r9StoreC.claimPendingDispatch(
      "sess-r9-rel",
      { msgId: qR9.msgId, payload: qR9.payload, enqueuedAt: qR9.enqueuedAt },
      { channel: "chat", claimToken: "chat:tabC-probe-after-b-404" },
    );
    expect(cAfterTabB404.status).toBe("conflict_other_channel");

    // Positive control: a brand-new FIRST steer attempt that immediately gets 404 DOES clear `_steerPendingKey`!
    const r10SeedSock = makeTabSocket(r9StoreA, [], false);
    r10SeedSock.ensureSession("sess-r10-first404", "main");
    await r10SeedSock.sendMessage({ sessId: "sess-r10-first404", agentId: "main", text: "首次转投即404可安全解锁" });
    const qFirst404 = r10SeedSock.offlineQueue[0]!;
    await r9StoreA.putSessionDurably(r10SeedSock.toStored("sess-r10-first404")!);
    await r9StoreA.putPendingDispatch("sess-r10-first404", {
      msgId: qFirst404.msgId,
      payload: qFirst404.payload,
      enqueuedAt: qFirst404.enqueuedAt,
    });
    const r10Hydrated = (await new SessionStore("u-r9-steer-release", r9SteerIdb, { now: () => fakeClock }).getAllForHydration()).find(
      (s) => s.id === "sess-r10-first404",
    )!;
    r9SockA.loadStored(structuredClone(r10Hydrated));
    const firstOnlyClaim = r9SockA.claimQueuedSteer("sess-r10-first404", qFirst404.msgId)!;
    expect(await firstOnlyClaim.ensureDurable()).toBe(true);
    expect(firstOnlyClaim.release({ definitelyNotDelivered: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 25));
    const cAfterFirstOnly404 = await r9StoreC.claimPendingDispatch(
      "sess-r10-first404",
      { msgId: qFirst404.msgId, payload: qFirst404.payload, enqueuedAt: qFirst404.enqueuedAt },
      { channel: "chat", claimToken: "chat:tabC-after-first404" },
    );
    expect(cAfterFirstOnly404.status).toBe("acquired");

    r9StoreA.close();
    r9StoreB.close();
    r9StoreC.close();

    // ── Part 12 (R11-B1): Attempt 1 retry queued while Attempt 0 late `outbound.ack` arrives via `sock.dispatch` ->
    //                      Attempt 1 MUST stay in both `offlineQueue` and IDB, and subsequently send over WS! ──
    const r11AckIdb = createSerializedSharedIdb();
    const r11Store = new SessionStore("u-r11-stale-ack", r11AckIdb, { leaseTtlMs: 2_000 });
    const r11SentFrames: Array<Record<string, unknown>> = [];
    const r11Sock = makeTabSocket(r11Store, r11SentFrames, false);
    r11Sock.ensureSession("sess-r11-ack", "main");
    await r11Sock.sendMessage({ sessId: "sess-r11-ack", agentId: "main", text: "第1轮重试不被第0轮迟到ACK误清" });
    const qR11 = r11Sock.offlineQueue[0]!;
    const msgIdR11 = qR11.msgId;
    const retryPayload1 = {
      ...structuredClone(qR11.payload),
      idempotencyKey: `web:${msgIdR11}:1`,
      ts: qR11.enqueuedAt + 100,
    };
    qR11.payload = retryPayload1;
    const userR11 = r11Sock.sessions.get("sess-r11-ack")!.messages.find((m) => m.id === msgIdR11)!;
    userR11._sendAttempt = 1;
    await r11Store.putSessionDurably(r11Sock.toStored("sess-r11-ack")!);
    await r11Store.putPendingDispatch("sess-r11-ack", {
      msgId: msgIdR11,
      payload: retryPayload1,
      enqueuedAt: retryPayload1.ts,
    });

    // Deliver BOTH flavors of late Attempt 0 ACK (`admitted: true` AND `deduplicated: true`) through `ChatSocket.dispatch`!
    r11Sock.dispatch({
      type: "outbound.ack",
      peer: { kind: "dm", id: "sess-r11-ack" },
      clientMessageId: msgIdR11,
      idempotencyKey: `web:${msgIdR11}:0`,
      admitted: true,
      accepted: true,
    } as never);
    r11Sock.dispatch({
      type: "outbound.ack",
      peer: { kind: "dm", id: "sess-r11-ack" },
      clientMessageId: msgIdR11,
      idempotencyKey: `web:${msgIdR11}:0`,
      deduplicated: true,
    } as never);
    await new Promise((r) => setTimeout(r, 25));

    // Attempt 1 MUST still be queued in memory AND persisted in IDB!
    expect(r11Sock.offlineQueue).toHaveLength(1);
    expect(r11Sock.offlineQueue[0]!.payload.idempotencyKey).toBe(`web:${msgIdR11}:1`);
    const idbStillPending = await new SessionStore("u-r11-stale-ack", r11AckIdb).getPendingDispatches();
    expect(idbStillPending).toHaveLength(1);
    expect(idbStillPending[0]!.payload.idempotencyKey).toBe(`web:${msgIdR11}:1`);

    // Bring WS online -> Attempt 1 MUST dispatch!
    r11Sock.ws = { readyState: 1 } as unknown as WebSocket;
    r11Sock.relayReady = true;
    r11Sock.kickDispatchPump();
    await new Promise((r) => setTimeout(r, 30));
    expect(r11SentFrames).toHaveLength(1);
    expect(r11SentFrames[0]!.idempotencyKey).toBe(`web:${msgIdR11}:1`);
    r11Store.close();
  });
});
