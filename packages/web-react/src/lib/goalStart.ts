import { userFacingError } from "./userErrorView";
import type { GoalStateSnapshot } from "@openclaude/protocol/goalState";

type GoalStartDeps = {
  isBusy: () => boolean;
  save: () => Promise<GoalStateSnapshot>;
  apply: (goal: GoalStateSnapshot) => void;
  autoStart?: boolean;
  start?: (goal: GoalStateSnapshot) => Promise<unknown>;
};

/** One explicit UI action, not a snapshot effect: loading/reconnecting never starts work.
 * Capture busy before saving as well as after it. A running turn finishing during the
 * save must not turn a goal edit into an extra prompt. Same-session concurrent clicks
 * share the operation; the existing send path owns dispatch, offline queue and retries.
 */
export function createGoalStarter() {
  const pending = new Map<string, Promise<GoalStateSnapshot>>();
  return (sessionId: string, deps: GoalStartDeps): Promise<GoalStateSnapshot> => {
    const existing = pending.get(sessionId);
    if (existing) return existing;
    const wasBusy = deps.isBusy();
    const shouldStart = deps.autoStart !== false && Boolean(deps.start);
    const operation = Promise.resolve()
      .then(async () => {
        const goal = await deps.save();
        deps.apply(goal);
        if (!shouldStart || goal.status !== "active" || wasBusy || deps.isBusy()) {
          return goal;
        }
        try {
          if ((await deps.start?.(goal)) === false) {
            throw new Error("费用确认已取消或发送未完成");
          }
        } catch (error) {
          const reason = userFacingError(error, "发送失败");
          throw new Error(`目标已保存，但未能启动：${reason}。可再次点击保存重试。`);
        }
        return goal;
      })
      .finally(() => {
        pending.delete(sessionId);
      });
    pending.set(sessionId, operation);
    return operation;
  };
}
