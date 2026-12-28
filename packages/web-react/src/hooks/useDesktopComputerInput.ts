import { useCallback, useLayoutEffect, useRef } from "react";
import { accountDraftKey, NEW_COMPOSER_DRAFT_KEY, readDraft } from "../lib/composerDraft";
import { supportsDesktopComputerUse } from "../lib/desktopClientEnv";
import {
  clearExecutionHandoff, peekExecutionHandoff, queueExecutionHandoff, sessionDevice,
} from "../lib/sessionExecution";
import type { AuthSession } from "../lib/types";
import type { UseChatSocket } from "./useChatSocket";
import type { SessionExecution } from "./useSessionExecution";

export interface DesktopComputerOwner {
  userId: string;
  auth: AuthSession;
  current: () => boolean;
  route: SessionExecution;
  chat: Pick<UseChatSocket, "matchesExecution" | "localReady">;
  inProject: boolean;
  newChat: () => void;
}

interface Editor {
  owner?: DesktopComputerOwner | null;
  occupied: boolean;
  disabled: boolean;
  busy: boolean;
  send: (text: string) => unknown;
  stage: (text: string) => void;
}

interface Input {
  requestId: string;
  account: string;
  deviceId: string;
  intent: "act" | "guide";
  text: string;
}

type Move = {
  input: Input;
  auth: AuthSession;
  epoch: number;
  draftId?: string;
  handoff?: ReturnType<typeof peekExecutionHandoff>;
  timer: number;
};

const seen = new Set<string>();
const unavailable = "请在「设置 → 我的电脑」确认这台电脑已连接，再发送。";
const draftBusy = "输入框里已有内容，请先处理草稿。";

function reply(requestId: string, status: "sent" | "staged" | "rejected", message: string) {
  window.dispatchEvent(new CustomEvent("clarvy:computer-receipt", { detail: { requestId, status, message } }));
}

function ownsDevice(owner: DesktopComputerOwner | null | undefined, input: Input): owner is DesktopComputerOwner {
  if (!owner || !owner.current() || !input.deviceId || input.account !== owner.userId) return false;
  const { route } = owner;
  const view = route.nativeLocal;
  return view?.account === owner.userId && view.state === "ready" && view.device_id === input.deviceId &&
    !route.switching && route.deviceUsable(route.devices.find(d => d.id === input.deviceId));
}

function here({ route, userId }: DesktopComputerOwner) {
  return route.executionEnv === "desktop" && route.deviceId === route.nativeLocal?.device_id &&
    !!route.deviceId && sessionDevice(userId, route.sessionId) === route.deviceId;
}

function stage(editor: Editor, input: Input) {
  editor.stage(input.text);
  reply(input.requestId, "staged", "已放入这台电脑的对话，请确认后发送。");
}

/**
 * The bar is another text input, not proof of permission. Never route from event
 * data, issue a platform confirmation, or send through a second model/socket.
 * Crossing a conversation boundary always leaves a draft, never a delayed send.
 */
export function useDesktopComputerInput(editor: Editor) {
  const last = useRef(editor);
  const move = useRef<Move | null>(null);
  const sending = useRef(false);
  const enabled = editor.owner !== undefined;

  const finishMove = useCallback((pending: Move, message?: string) => {
    if (move.current !== pending) return;
    move.current = null;
    window.clearTimeout(pending.timer);
    if (pending.handoff && peekExecutionHandoff(pending.input.account) === pending.handoff) clearExecutionHandoff();
    if (message) reply(pending.input.requestId, "rejected", message);
    else stage(last.current, pending.input);
  }, []);

  useLayoutEffect(() => {
    last.current = editor;
    const pending = move.current;
    if (!pending) return;
    const owner = editor.owner;
    if (!ownsDevice(owner, pending.input) || owner.auth !== pending.auth ||
        owner.auth.snapshot().epoch !== pending.epoch || editor.disabled || editor.occupied) {
      finishMove(pending, editor.occupied ? draftBusy : unavailable);
      return;
    }
    const { route } = owner;
    if (!route.draft || owner.inProject || (pending.draftId && route.sessionId !== pending.draftId)) {
      finishMove(pending, "对话已更改，指令未发送。");
    } else if (here(owner)) {
      finishMove(pending);
    } else if (route.deviceId || route.localMessage) {
      finishMove(pending, unavailable);
    }
  });

  useLayoutEffect(() => {
    if (!enabled || !supportsDesktopComputerUse()) return;
    const receive = async (event: Event) => {
      const data = (event as CustomEvent<Input>).detail;
      const id = data?.requestId;
      if (typeof id !== "string" || !id || id.length > 128 || seen.has(id)) return;
      seen.add(id);
      if (seen.size > 128) seen.delete(seen.values().next().value!);
      const reject = (message: string) => reply(id, "rejected", message);
      if (typeof data.text !== "string" || !data.text.trim() || data.text.length > 4096 ||
          (data.intent !== "act" && data.intent !== "guide")) return reject("请检查指令内容。");
      const input = { ...data, text: data.intent === "guide" ? `只指引，不要代我操作：${data.text}` : data.text };
      const current = last.current;
      const { owner } = current;
      if (!ownsDevice(owner, input)) return reject(unavailable);
      if (sending.current || move.current || current.disabled) return reject("请稍候，当前对话还未就绪。");
      if (current.occupied) return reject(draftBusy);
      const { route, auth, chat, userId } = owner;
      if (!here(owner)) {
        if (route.deviceId === input.deviceId || route.awaitingConfirmation) return reject(unavailable);
        const changeDraft = route.draft && !owner.inProject;
        if (changeDraft && !route.canChange()) return reject(unavailable);
        if (!changeDraft && readDraft(accountDraftKey(NEW_COMPOSER_DRAFT_KEY, userId))) return reject(draftBusy);
        const pending: Move = {
          input, auth, epoch: auth.snapshot().epoch, draftId: changeDraft ? route.sessionId : undefined,
          timer: window.setTimeout(() => finishMove(pending, unavailable), 3000),
        };
        move.current = pending;
        try {
          if (changeDraft) {
            if (!await route.switchExecutionEnv("desktop", input.deviceId)) finishMove(pending, unavailable);
          } else {
            queueExecutionHandoff(userId, input.deviceId);
            pending.handoff = peekExecutionHandoff(userId);
            owner.newChat();
          }
        } catch { finishMove(pending, unavailable); }
        return;
      }
      if (route.awaitingConfirmation || !chat.matchesExecution?.(route.sessionId)) return reject(unavailable);
      if (current.busy || !chat.localReady?.(route.sessionId) || input.text.trimStart().startsWith("/")) {
        return stage(current, input);
      }
      sending.current = true;
      try {
        if (await current.send(input.text) === true) reply(id, "sent", "已发送到这台电脑的对话。");
        else reject("请在主对话里核对发送状态。");
      } catch {
        reject("无法确认是否已发送，请先查看主对话。");
      } finally { sending.current = false; }
    };
    window.addEventListener("clarvy:computer-input", receive);
    return () => {
      window.removeEventListener("clarvy:computer-input", receive);
      if (move.current) finishMove(move.current, "对话已关闭，指令未发送。");
    };
  }, [enabled, finishMove]);
}
