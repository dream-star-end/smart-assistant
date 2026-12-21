import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import type { ChatMessage } from "../lib/chat/model";
import { accountDraftKey, teardownComposerDrafts, writeDraft } from "../lib/composerDraft";
import { captureIdentityAttempt, resolveIdentity } from "../lib/resolvedIdentity";
import { type ChatCardActionsInput, useChatCardActions } from "./useChatCardActions";

// Codex 审查 #1214 r1 P1:超长消息在会话里只是占位行(原文在 sidecar,text 为空)。错误卡「修改消息」
// 经 resolveRetryTarget 拿到的就是这行;直接塞进输入框会写入空串、冲掉现有草稿。
const placeholder = {
  id: "u-long",
  role: "user",
  text: "",
  ts: 1,
  status: "error",
  _userPayloadDeferred: true,
  _deferredRetryEligible: true,
} as ChatMessage;

function setup(
  load: ChatCardActionsInput["loadExactUserMessage"],
  extra?: Partial<ChatCardActionsInput>,
) {
  const auth = createMemoryAuthSession(() => {}, "alice-a");
  const input = {
    authRef: { current: auth },
    identity: resolveIdentity(captureIdentityAttempt(auth, "alice-a"), "alice"),
    demo: false,
    activeId: "s1",
    communityBlogEnabled: true,
    chat: {},
    agent: { id: "fixture" },
    loadExactUserMessage: vi.fn(load),
    setComposerPrefill: vi.fn(),
    setMessageReplyTarget: vi.fn(),
    toast: vi.fn(),
    openManage: vi.fn(), openBlog: vi.fn(), openPane: vi.fn(), openSettings: vi.fn(),
    setCollapsed: vi.fn(), setBoardOpen: vi.fn(),
    ...extra,
  } as unknown as ChatCardActionsInput;
  const { result, rerender } = renderHook((props) => useChatCardActions(props), { initialProps: input });
  return {
    input,
    editQueued: (msg: ChatMessage) => result.current.cardCallbacks.onEditQueued!(msg),
    switchSession: (activeId: string | undefined) => rerender({ ...input, activeId }),
    edit: (msg: ChatMessage) => result.current.cardCallbacks.onEditResend!(msg),
  };
}

afterEach(() => {
  cleanup();
  teardownComposerDrafts("alice");
});

it("「修改消息」遇到占位行:先取完整原文(与重试同一条水合路径)再填输入框", async () => {
  const { input, edit } = setup(async (m) => ({ ...m, text: "完整的超长原文", _userPayloadDeferred: undefined }));
  await edit(placeholder);
  expect(input.loadExactUserMessage).toHaveBeenCalledTimes(1);
  expect(input.loadExactUserMessage).toHaveBeenCalledWith(placeholder);
  expect(input.setComposerPrefill).toHaveBeenCalledTimes(1);
  expect(input.setComposerPrefill).toHaveBeenCalledWith(expect.objectContaining({ text: "完整的超长原文" }));
});

const loadFailures: Array<[string, ChatCardActionsInput["loadExactUserMessage"]]> = [
  ["取不到原文", async () => null],
  ["读取抛错", async () => Promise.reject(new Error("offline"))],
];

it.each(loadFailures)("%s:不动现有草稿,提示加载失败", async (_name, load) => {
  const { input, edit } = setup(load);
  await edit(placeholder);
  expect(input.setComposerPrefill).not.toHaveBeenCalled();
  expect(input.toast).toHaveBeenCalledWith("原始消息加载失败，请重试", "error");
});

it("普通消息照旧直接填入原文", async () => {
  const { input, edit } = setup(async (m) => m);
  await edit({ id: "u1", role: "user", text: "短消息", ts: 1 } as ChatMessage);
  expect(input.setComposerPrefill).toHaveBeenCalledWith(expect.objectContaining({ text: "短消息" }));
});

// Codex 审查 #1214 r2 P1:会话 A 的异步原文不得回填到会话 B 的共用 composer。
it.each(["s2", undefined])("加载原文时切到 %s:丢弃迟到回填,保留当前草稿", async (nextSession) => {
  let resolve!: (message: ChatMessage) => void;
  const loaded = new Promise<ChatMessage>((done) => { resolve = done; });
  const { input, edit, switchSession } = setup(() => loaded);
  const pending = edit(placeholder);
  expect(input.loadExactUserMessage).toHaveBeenCalledWith(placeholder);
  switchSession(nextSession);
  await act(async () => {
    resolve({ ...placeholder, text: "会话 A 的完整原文", _userPayloadDeferred: undefined });
    await pending;
  });
  expect(input.setComposerPrefill).not.toHaveBeenCalled();
});

it("OCV5-1484: 编辑重发时保留原消息附件、携带编辑轮次信息，已有草稿先确认覆盖", async () => {
  writeDraft(accountDraftKey("s1", "alice"), "正在编写的新草稿");
  const confirmDialog = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const msgWithMediaAndReply = {
    id: "u-media",
    role: "user",
    text: "带图与引用的原消息",
    ts: 2,
    _media: [{ kind: "image", url: "/api/media/shot.png", filename: "shot.png" }],
    _replyTo: { messageId: "a0", role: "assistant", text: "被引用的回复" },
  } as ChatMessage;
  const sessionMsgs: ChatMessage[] = [
    { id: "u-first", role: "user", text: "第一条", ts: 1 },
    { id: "a0", role: "assistant", text: "回复", ts: 1 },
    msgWithMediaAndReply,
  ];

  const { input, edit } = setup(async (m) => m, {
    confirmDialog,
    sockRef: {
      current: { getMessages: () => sessionMsgs },
    } as unknown as ChatCardActionsInput["sockRef"],
  });

  // 第一次取消覆盖 → 保留现有草稿
  await edit(msgWithMediaAndReply);
  expect(confirmDialog).toHaveBeenCalledTimes(1);
  expect(input.setComposerPrefill).not.toHaveBeenCalled();

  // 第二次确认覆盖 → 回填文字 + 恢复引用 + 保留附件 + 标记正在编辑第 2 条，不再提示“请重新添加”
  await edit(msgWithMediaAndReply);
  expect(confirmDialog).toHaveBeenCalledTimes(2);
  expect(input.setComposerPrefill).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "带图与引用的原消息",
      media: [{ kind: "image", url: "/api/media/shot.png", filename: "shot.png" }],
      editingInfo: { messageId: "u-media", messageNumber: 2 },
    }),
  );
  expect(input.setMessageReplyTarget).toHaveBeenCalledWith({
    sessionId: "s1",
    quote: { messageId: "a0", role: "assistant", text: "被引用的回复" },
  });
  expect(input.toast).not.toHaveBeenCalled();
});

it("编辑应用消息先取完整原文，模式单独恢复，不重复把标记写入输入框", async () => {
  const { input, edit } = setup(async (m) => ({
    ...m, text: "[应用开发模式]\r\n\r\n做一个记账本\r\n可离线", _userPayloadDeferred: undefined,
  }));
  await edit(placeholder);
  expect(input.setComposerPrefill).toHaveBeenCalledWith({
    text: "做一个记账本\r\n可离线",
    appMode: true,
    nonce: expect.any(Number),
    editingInfo: { messageId: "u-long", messageNumber: 1 },
  });
});

it("编辑队列读取最新正文，仅移除应用标记，保留其它上下文和用户同名文字", () => {
  const editQueuedMessage = vi.fn()
    .mockReturnValueOnce("[应用开发模式]\n[使用技能] /ui\n\n制作应用")
    .mockReturnValueOnce("[应用开发模式] 解释这个词");
  const { input, editQueued } = setup(async (m) => m, {
    sockRef: { current: { editQueuedMessage } } as unknown as ChatCardActionsInput["sockRef"],
  });
  const queued = { id: "q", role: "user", text: "旧内容", ts: 1, status: "queued" } as ChatMessage;
  editQueued(queued);
  expect(editQueuedMessage).toHaveBeenCalledWith("s1", "q");
  expect(input.setComposerPrefill).toHaveBeenLastCalledWith({
    text: "[使用技能] /ui\n\n制作应用", appMode: true, nonce: expect.any(Number),
  });
  editQueued(queued);
  expect(input.setComposerPrefill).toHaveBeenLastCalledWith({
    text: "[应用开发模式] 解释这个词", nonce: expect.any(Number),
  });
});
