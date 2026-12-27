/** POST to the configured repair tunnel; never follow redirects with signed headers. */
export async function postRepairCallback(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
): Promise<{ status: number; text: () => Promise<string> }> {
  // M5:redirect 'manual' —— 3xx 不跟随(okStatus 只认 2xx → 3xx 按失败),封死重定向出网逃逸。
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: "manual",
    signal: init.signal,
  });
  return { status: res.status, text: () => res.text() };
}
