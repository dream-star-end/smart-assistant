import type { StoredSession } from "../lib/persist";
import type { Session, SessionMeta } from "../lib/types";

/** IndexedDB 注水的 StoredSession → 侧栏 Session（updatedAt 统一 ISO 串，便于排序展示）。*/
export function storedToSession(s: StoredSession, ownerUserId: string): Session {
  return {
    id: s.id,
    title: s.title || "新对话",
    ownerUserId,
    createdAt: s.createdAt,
    lastAt: s.lastAt,
    updatedAt: new Date(s.updatedAt ?? s.lastAt ?? Date.now()).toISOString(),
    messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
    // modelId 无值时不落键:upsertSessions 的 spread 合并按"键缺席=不表态"保留另一侧的值。
    ...(s._selectedModelId ? { modelId: s._selectedModelId } : {}),
  };
}

/** server canonical SessionMeta（gateway listSessions）→ 侧栏 Session。*/
export function metaToSession(m: SessionMeta, ownerUserId: string): Session {
  return {
    id: m.id,
    title: m.title || "新对话",
    ownerUserId,
    createdAt: m.createdAt,
    updatedAt: new Date(m.updatedAt ?? m.lastAt ?? Date.now()).toISOString(),
    messageCount: m.messageCount ?? 0,
    pinned: m.pinned === true,
    projectId: m.projectId ?? null,
    runState: m.runState === "running" ? "running" : "idle",
    lastOutcome: m.lastOutcome ?? null,
    lastErrorCode: m.lastErrorCode ?? null,
    archived: m.archived === true,
    unread: m.unread === true,
    lastAt: m.lastAt,
    // 服务端无值(该会话从未显式选过/PATCH 尚未落地)= 键缺席,server-wins 合并不清掉本地意图。
    ...(m.modelId ? { modelId: m.modelId } : {}),
    // 本机对话才有值；缺席 = 云端（或尚未上报），合并时不清掉本地已知的设备。
    ...(m.executionDeviceId ? { executionDeviceId: m.executionDeviceId } : {}),
    ...(m.agentId ? { agentId: m.agentId } : {}),
    ...(m.lastMessagePreview ? { lastMessagePreview: m.lastMessagePreview } : {}),
  };
}

/** Caller has already checked freshness. Preserve list indexes on unchanged history reads. */
export function applyHistoryModel(sessions: Session[], id: string, modelId: string): Session[] {
  const index = sessions.findIndex((s) => s.id === id);
  const row = sessions[index];
  if (!row || row.modelId === modelId) return sessions;
  const next = sessions.slice();
  next[index] = { ...row, modelId };
  return next;
}
