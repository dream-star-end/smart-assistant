/**
 * 后台回合「继续」软确认接线(B4-SPEC §3.2/§3.5, UXE-B4a)。
 *
 * 独立后台横幅已永久并入 QueuedSendList / TurnCostReminder（`notice` 恒为 `null`，
 * 不再挂载 5s 空转定时器）；本 Hook 仅负责按 `runningSendBehavior` 包裹发送软确认。
 */
import type { ConfirmChoice, ConfirmOpts } from "../components/ui/ConfirmDialog";
import {
  type BackgroundTurnNoticeView,
  backgroundSendConfirm,
  isBackgroundTurnOpen,
  runningUserText,
} from "../lib/chat/backgroundTurnNotice";
import { classifyBackgroundSend } from "../lib/chat/continuationNudge";
import type { ChatSession } from "../lib/chat/model";
import type { UseChatSocket } from "./useChatSocket";
import { type RunningSendBehavior, useLocalComposerPrefs } from "./useLocalComposerPrefs";

export type UseBackgroundTurnInput = {
  chat: Pick<UseChatSocket, "status" | "dispatchStatus">;
  /** 当前会话(就地 mutation 的同一对象,App 随 chat.version 重渲)。 */
  sess: ChatSession | undefined;
  /** 非 demo、未被 gate 拦住。 */
  enabled: boolean;
  queuedCount: number;
  /** 窄屏(<md):短文案,进 Composer 的 banner 插槽。 */
  compact: boolean;
  confirm: (opts: ConfirmOpts) => Promise<ConfirmChoice>;
  /** 可选覆盖运行中默认发送策略；缺省实时读取 useLocalComposerPrefs()。 */
  runningSendBehavior?: RunningSendBehavior;
};

export function useBackgroundTurn({
  chat,
  sess,
  enabled,
  confirm,
  runningSendBehavior: runningSendBehaviorOverride,
}: UseBackgroundTurnInput) {
  const localPrefs = useLocalComposerPrefs();
  const runningSendBehavior = runningSendBehaviorOverride ?? localPrefs.runningSendBehavior;
  const notice: BackgroundTurnNoticeView | null = null;

  /** 本轮在跑时,若策略为排队(queue),「继续」类或重复的消息先软确认;选「先不发」返回 false,Composer 保留草稿。
   *  用户已明确选定「发送不中断(steer)」或「打断立即发送(interrupt)」时尊重所选策略,不再弹多余软确认。 */
  const guardSend = async <T>(
    text: string,
    media: readonly unknown[] | undefined,
    run: () => T | Promise<T>,
  ): Promise<T | false> => {
    if (
      runningSendBehavior === "queue" &&
      enabled &&
      sess &&
      isBackgroundTurnOpen(sess, chat.dispatchStatus(sess.id))
    ) {
      const kind = classifyBackgroundSend({ text, hasMedia: !!media?.length, runningText: runningUserText(sess) });
      if (kind && (await confirm(backgroundSendConfirm(kind, text, chat.status.cls === "connected"))) !== true) {
        return false;
      }
    }
    return run();
  };

  return { notice, guardSend };
}
