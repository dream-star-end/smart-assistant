// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, test, vi } from "vitest";

const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
const origin = "https://app.example";
const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
const stalled = () => new Promise<Response>(() => {});

function worker() {
  vi.useFakeTimers();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const match = vi.fn<() => Promise<Response | undefined>>().mockResolvedValue(undefined);
  const put = vi.fn();
  let dispatch!: (event: { request: object; respondWith: (value: Promise<Response>) => void }) => void;
  runInNewContext(source, {
    self: {
      location: { origin },
      addEventListener(name: string, handler: typeof dispatch) {
        if (name === "fetch") dispatch = handler;
      },
    },
    caches: { match, open: async () => ({ put }) },
    URL, Response, AbortController, setTimeout, clearTimeout, fetch,
  });
  const controller = new AbortController();
  function navigate(path: string, method = "GET") {
    let result: Promise<Response> | undefined;
    const request = { method, url: new URL(path, origin).href, mode: "navigate", signal: controller.signal };
    dispatch({ request, respondWith(value) { result = value; } });
    return result;
  }
  return { navigate, fetch, match, put, controller };
}

afterEach(() => { vi.useRealTimers(); });

test("a stuck old session retries once; the late original cannot overwrite the new shell", async () => {
  const { navigate, fetch, put, match } = worker();
  let late!: (res: Response) => void;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }))
    .mockResolvedValueOnce(html("new build"));
  const result = navigate("/s/old_tab-1");
  await vi.advanceTimersByTimeAsync(3999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]![0]).toBe(fetch.mock.calls[0]![0]);
  expect(fetch.mock.calls[1]![1]?.cache).toBe("no-store");
  expect(await (await result)!.text()).toBe("new build");
  late(html("obsolete"));
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(put).toHaveBeenCalledTimes(1);
  expect(await put.mock.calls[0]![1].text()).toBe("new build");
  expect(match).not.toHaveBeenCalled();
});

test("a slow first response can still win and cancel the pending retry", async () => {
  const { navigate, fetch } = worker();
  fetch.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(html("ok")), 5000)))
    .mockImplementationOnce(stalled);
  const result = navigate("/");
  await vi.advanceTimersByTimeAsync(5000);
  expect(await (await result)!.text()).toBe("ok");
  expect(fetch.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("two hung attempts use the offline shell; hung storage also has a deadline", async () => {
  const { navigate, fetch, match } = worker();
  fetch.mockImplementation(stalled);
  match.mockResolvedValueOnce(html("offline")).mockImplementationOnce(stalled);
  const a = navigate("/index.html");
  await vi.advanceTimersByTimeAsync(12000);
  expect(await (await a)!.text()).toBe("offline");
  expect(fetch.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  const b = navigate("/");
  await vi.advanceTimersByTimeAsync(13000);
  expect((await b)?.status).toBe(503);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});

test("an HTTP response, including refusal, is authoritative; no duplicate request or stale fallback", async () => {
  const { navigate, fetch, match } = worker();
  fetch.mockResolvedValueOnce(html("ok")).mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect((await navigate("/"))?.status).toBe(200);
  expect((await navigate("/s/test"))?.status).toBe(403);
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(match).not.toHaveBeenCalled();
});

test("cancelled navigations, query strings and non-workspace routes never replay", async () => {
  const { navigate, fetch, controller } = worker();
  fetch.mockImplementation(stalled);
  navigate("/?code=test");
  navigate("/s/test?return=1");
  navigate("/other");
  navigate("/s/test");
  controller.abort();
  await vi.advanceTimersByTimeAsync(15000);
  expect(fetch).toHaveBeenCalledTimes(4);
  for (const path of ["/api/me", "/ws", "/admin.html", "/desktop-downloads/bin", "https://other.example/"]) {
    expect(navigate(path)).toBeUndefined();
  }
  expect(navigate("/", "POST")).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("headers alone cannot suppress recovery while the first HTML body is stalled", async () => {
  const { navigate, fetch } = worker();
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode("<!doctype html>"));
    setTimeout(() => controller.close(), 5000);
  } });
  fetch.mockResolvedValueOnce(new Response(stream, { headers: { "Content-Type": "text/html" } }))
    .mockResolvedValueOnce(html("complete"));
  const result = navigate("/s/partial");
  await vi.advanceTimersByTimeAsync(5100);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await (await result)!.text()).toBe("complete");
});
