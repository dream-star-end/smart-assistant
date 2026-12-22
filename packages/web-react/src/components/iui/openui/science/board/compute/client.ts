import type { AuthSession } from "../../../../../../lib/types";
import { ApiError, fetchAuthenticatedJson } from "../../../../../../lib/api/http";
import type { Job, Spec } from "./model";

export type Owner = { auth: AuthSession; epoch: number; sessionKey: string };
export type Request = { requestId: string; spec: Spec; sessionKey: string; parentId?: string };

const jobs = "/api/science-compute/jobs";
const path = (id:string) => jobs + "/" + encodeURIComponent(id);
export const api = {
  list: (a: AuthSession, signal: AbortSignal) =>
    fetchAuthenticatedJson<{ jobs: Job[] }>(a, jobs, { signal, cache:"no-store" }),
  job: (a: AuthSession, signal: AbortSignal, id: string) =>
    fetchAuthenticatedJson<{ job: Job }>(a, path(id), { signal, cache:"no-store" }),
  cancel: (a: AuthSession, signal: AbortSignal, id: string) =>
    fetchAuthenticatedJson<{ job: Job }>(a, path(id) + "/cancel", { signal, method:"POST", body:"{}" }),
  submit: (a: AuthSession, signal: AbortSignal, body: Request) =>
    fetchAuthenticatedJson<{ job: Job }>(a, jobs, { signal, method:"POST", body:JSON.stringify(body) }),
};

export function denied(error: unknown) {
  return error instanceof ApiError && [401,403,404].includes(error.status);
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return "队列已满，稍后再试。";
    if (error.status === 404) return "任务不存在或已过期。";
    if (error.status === 409) return "任务状态已改变，请刷新后再试。";
    if (error.status >= 500) return "服务暂不可用，请稍后刷新任务。";
  }
  return error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ?
    error.message.slice(0, 150) : "操作未确认，请刷新任务后再试。";
}
