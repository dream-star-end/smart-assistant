import type { BackgroundTurnNoticeView } from "../../lib/chat/backgroundTurnNotice";

/**
 * 独立后台回合横幅已退场：排队与续发状态已整合进 `QueuedSendList`。保留导出以兼容懒加载壳。
 */
export function BackgroundTurnBanner(_props: { notice?: BackgroundTurnNoticeView | null }) {
  return null;
}
