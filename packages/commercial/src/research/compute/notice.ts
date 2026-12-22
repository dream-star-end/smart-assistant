import { isCanonicalSessionId, parseSessionKey } from "@openclaude/protocol";
import { appendServerAuthoredMessage, classifyClientSessions } from "@openclaude/storage";
import type { Job } from "./contract.js";

type NoticeStorage = {
  classify: typeof classifyClientSessions;
  append: typeof appendServerAuthoredMessage;
};
const storage: NoticeStorage = { classify: classifyClientSessions, append: appendServerAuthoredMessage };
type Broadcast = (uid: bigint, frame: Record<string, unknown>) => void;

export function origin(userId: number, key: string | null) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || !key) return null;
  let sessionId = key;
  // ChatInteractionContext supplies a peer id; the container supplies an OC_SESSION_KEY.
  // Never accept group/task/IM keys, and never fall back to the most recent chat.
  if (key.startsWith("agent:")) {
    try {
      const parsed = parseSessionKey(key);
      if (parsed.channel !== "webchat" || parsed.scope !== "dm" ||
          !isCanonicalSessionId(parsed.agentId) || !parsed.peerId) return null;
      sessionId = parsed.peerId;
    } catch {
      return null;
    }
  }
  if (!isCanonicalSessionId(sessionId) || sessionId.includes(":")) return null;
  return { sessionId, userId: `c:${userId}` };
}

/** Reject foreign or deleted conversations at submit time. Never trust a body-supplied uid. */
export async function validateOrigin(userId: number, sessionKey: string, deps = storage): Promise<boolean> {
  const ref = origin(userId, sessionKey);
  if (!ref) return false;
  const [row] = await deps.classify([ref]);
  return row?.state === "active" && row.sessionId === ref.sessionId && row.userId === ref.userId;
}

function messageText(job: Job): string | null {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(job.id)) return null;
  // No user-controlled label, code, stderr, CSV or prompt crosses this boundary.
  const prefix = "科研计算 · " + job.id.slice(0, 8);
  switch (job.status) {
    case "completed":
      return prefix + " 已完成。\n\n```openui\nroot = Col([v])\n" +
        `v = ScienceBoard("计算结果","linked",[],[],[],"","","","","${job.id}")\n` + "```";
    case "cancelled": return prefix + " 已取消。需要继续时，直接在这里告诉我。";
    case "timed_out": return prefix + " 已达到 3 小时运行上限。可以在这里让我检查并拆分计算。";
    case "failed": return prefix + " 未完成。直接在这里说「帮我检查这次计算」即可。";
    default: return null;
  }
}

/**
 * Terminal outbox consumer. A server-authored message (not a model turn) is
 * persisted once even if the process dies after append but before queue ACK.
 * The scoped append verifies ownership and tombstones atomically, including
 * sessions deleted or transferred between submission and completion.
 */
export async function deliverNotice(job: Job, broadcast?: Broadcast, deps = storage): Promise<boolean> {
  const ref = origin(job.userId, job.sessionKey);
  const text = messageText(job);
  if (!ref || !text || !job.finishedAt) return false;
  const ts = Date.parse(job.finishedAt);
  if (!Number.isFinite(ts)) return false;
  const verdict = await deps.append(ref.sessionId, ref.userId, {
    id: `science-result:${job.id}`, role: "assistant", text, ts,
  });
  if (!verdict.applied && verdict.reason !== "already_exists") {
    // A missing row can be a pending Web session save. Only a tombstone is terminal.
    return verdict.reason === "session_deleted";
  }

  // The hint has no payload. Clients that are offline sync the persisted row on reconnect.
  broadcast?.(BigInt(job.userId), {
    type: "sys.science_result", sessionId: ref.sessionId, jobId: job.id, ts,
  });
  return true;
}
