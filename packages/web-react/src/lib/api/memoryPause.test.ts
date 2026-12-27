import { afterEach, expect, test, vi } from "vitest";
import { api } from "../api";
import { createMemoryAuthSession } from "../authSession";

const auth = createMemoryAuthSession(() => {}, "memory-test");
const file = "prefs.md";
const base = "/api/agents/main/memory";
const version = "deadbeef12345678";
const answer = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json" },
});
afterEach(() => { vi.unstubAllGlobals(); });

test("暂停列表与详情独立寻址，旧网关忽略 view 或返回其他记录时拒绝混用", async () => {
  const item = { file, version, paused: true };
  const request = vi.fn()
    .mockResolvedValueOnce(answer({ kind: "paused", files: [item] }))
    .mockResolvedValueOnce(answer({ ...item, content: "记忆正文" }))
    .mockResolvedValueOnce(answer({ kind: "index", files: [item] }))
    .mockResolvedValueOnce(answer({ file, content: "别的记录", version }))
    .mockResolvedValueOnce(answer({ ...item, file: "else.md" }))
    .mockResolvedValueOnce(answer(item));
  vi.stubGlobal("fetch", request);
  await expect(api.getPausedMemories(auth, "main")).resolves.toEqual([item]);
  await expect(api.getMemoryFile(auth, "main", file, "paused")).resolves.toEqual({ ...item, content: "记忆正文" });
  expect(request.mock.calls[0]?.[0]).toBe(`${base}/memory?view=paused`);
  expect(request.mock.calls[1]?.[0]).toBe(`${base}/files/${file}?view=paused`);
  await expect(api.getPausedMemories(auth, "main")).rejects.toThrow();
  await expect(api.getMemoryFile(auth, "main", file, "paused")).rejects.toThrow();
  await expect(api.getMemoryFile(auth, "main", file, "paused")).rejects.toThrow();
  await expect(api.getMemoryFile(auth, "main", file)).rejects.toThrow();
});

test("暂停、恢复和忘记均要求版本前缀，冲突或回执不符不降级为普通写入或删除", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  for (const action of ["pause", "resume", "forget-paused"] as const) {
    request.mockResolvedValueOnce(answer({ ok: true, file, version, paused: action === "pause", removed: action === "forget-paused" }));
    await api.changeMemoryPause(auth, "main", file, action, version);
    expect(request).toHaveBeenLastCalledWith(`${base}/files/${file}`, expect.objectContaining({
      method: "PUT", body: JSON.stringify({ action, version: `state:${version}` }),
    }));
  }
  await expect(api.changeMemoryPause(auth, "main", file, "pause", "")).rejects.toThrow();
  request.mockResolvedValueOnce(answer({ ok: true, file, paused: false }));
  await expect(api.changeMemoryPause(auth, "main", file, "forget-paused", version)).rejects.toThrow();
  request.mockResolvedValueOnce(answer({ error: "conflict" }, 409));
  await expect(api.changeMemoryPause(auth, "main", file, "resume", version)).rejects.toMatchObject({ status: 409 });
  expect(request).toHaveBeenCalledTimes(5);
});

test("自动参考只写独立开关，不接受旧网关 410、未确认或相反状态", async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(answer({ ok: true, personalRecallEnabled: false }))
    .mockResolvedValueOnce(answer({ ok: true, personalRecallEnabled: false }))
    .mockResolvedValueOnce(answer({ error: "gone" }, 410));
  vi.stubGlobal("fetch", request);
  await expect(api.setPersonalMemoryRecall(auth, false)).resolves.toBe(false);
  expect(request).toHaveBeenCalledWith(`${base}/memory`, expect.objectContaining({
    method: "PUT", body: JSON.stringify({ personalRecallEnabled: false }),
  }));
  await expect(api.setPersonalMemoryRecall(auth, true)).rejects.toThrow();
  await expect(api.setPersonalMemoryRecall(auth, true)).rejects.toMatchObject({ status: 410 });
  expect(request).toHaveBeenCalledTimes(3);
});
