import type { Job } from "./contract.js";
import { origin, validateOrigin } from "./notice.js";
import * as queue from "./store.js";
import { InvalidInput, object, parseSpec, UUID } from "./validate.js";

type Dependencies = Pick<typeof queue, "recent" | "get" | "enqueue" | "cancel"> & {
  validateOrigin: typeof validateOrigin;
};
const services: Dependencies = {
  recent: queue.recent, get: queue.get, enqueue: queue.enqueue, cancel: queue.cancel, validateOrigin,
};

const failure = (status: number, error: string, message: string) => ({ status, body: { error, message } });
function visible(job: Job) {
  const { sessionKey: _origin, userId: _owner, ...view } = job;
  return view;
}

/** Read-only auto-render path. Neither the full job nor its diagnostics
 * belong in an answer. Never fall back to the user's recent tasks. */
export async function readResult(userId: number, id: string, sessionId: string | null,
  deps: Pick<Dependencies, "get" | "validateOrigin"> = services) {
  const missing = failure(404, "NOT_FOUND", "计算结果暂不可用");
  if (!UUID.test(id) || !sessionId || origin(userId, sessionId)?.sessionId !== sessionId) return missing;
  try {
    const job = await deps.get(userId, id);
    if (!job || job.userId !== userId || job.id !== id.toLowerCase()) return missing;
    // --no-notify jobs have no registered origin; their existing private
    // receipts are still scoped by authenticated owner and exact job id.
    if (job.sessionKey !== null && (origin(userId, job.sessionKey)?.sessionId !== sessionId ||
        !(await deps.validateOrigin(userId, sessionId)))) return missing;
    const { title, engine } = job.spec;
    return { status: 200, body: { job: {
      id: job.id, status: job.status, title, engine, progress: job.progress,
      ...(job.status === "completed" && job.resultCsv !== null ? { resultCsv: job.resultCsv } : {}),
    } } };
  } catch {
    return failure(503, "UNAVAILABLE", "暂时无法读取计算结果");
  }
}

export async function runCommand(userId: number, action: string, payload: unknown, deps = services) {
  if (!Number.isSafeInteger(userId) || userId < 1) return failure(403, "UNAUTHORIZED", "身份无效");
  const missing = failure(404, "NOT_FOUND", "计算任务不存在或已过期");
  if (!object(payload)) return failure(400, "INVALID_INPUT", "请求格式无效");
  try {
    if (action === "list") {
      const jobs = (await deps.recent(userId)).map(job => {
        const { title, engine, params } = job.spec;
        return { ...visible(job), resultCsv: null, spec: { title, engine, params, script: "" } };
      });
      return { status: 200, body: { jobs } };
    }
    if (action === "submit") {
      const { requestId, spec, parentId = null, sessionKey = null } = payload;
      if (typeof requestId !== "string" || !UUID.test(requestId) ||
          (parentId !== null && (typeof parentId !== "string" || !UUID.test(parentId)))) {
        return failure(400, "INVALID_REQUEST_ID", "需要有效的请求与版本标识");
      }
      const parsed = parseSpec(spec);
      if (sessionKey !== null && (typeof sessionKey !== "string" || !sessionKey || sessionKey.length > 512 ||
          !(await deps.validateOrigin(userId, sessionKey)))) {
        return failure(400, "INVALID_ORIGIN", "请从原会话提交，或关闭完成通知");
      }
      const job = await deps.enqueue(userId, requestId, parsed, sessionKey, parentId);
      return { status: 200, body: { job: visible(job) } };
    }
    if (action !== "status" && action !== "cancel") return missing;
    const id = payload.id;
    if (typeof id !== "string" || !UUID.test(id)) return missing;
    const job = await (action === "status" ? deps.get(userId,id) : deps.cancel(userId,id));
    return job ? { status: 200, body: { job: visible(job) } } : missing;
  } catch (err) {
    if (err instanceof InvalidInput) return failure(400, "INVALID_INPUT", err.message);
    if (err instanceof Error) {
      if (err.message === "parent") return missing;
      if (err.message === "conflict") return failure(409, "CONFLICT", "该请求编号已用于其他内容");
      if (err.message === "busy") return failure(429, "POOL_BUSY", "待执行任务已满，请稍后再试");
    }
    // Do not expose DB errors, user scripts, Docker socket or host paths.
    return failure(503, "UNAVAILABLE", "计算池暂不可用，请使用原请求编号重试");
  }
}
