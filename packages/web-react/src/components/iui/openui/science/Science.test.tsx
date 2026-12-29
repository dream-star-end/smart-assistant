import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MediaSignProvider } from "../../../../hooks/useSignedMedia";
import OpenUiBlock from "../OpenUiBlock";
import { initial, restore, snapshot } from "./experiment";
import { sha256Hex } from "./provenance";
import { Science } from "./Science";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("never mounts until the program has settled", () => {
  const code = 'root = Col([v])\nv = Science("时延","vlbi")';
  const { container } = render(<OpenUiBlock code={code} live />);
  expect(container.querySelector("[data-oui-science]")).toBeNull();
});

it("recomputes the physical result and cursor when the source angle changes", () => {
  const view = render(<Science spec={{ mode: "vlbi", title: "基线" }} />);
  const angle = screen.getByRole("slider", { name: /夹角/ });
  const graph = view.container.querySelector("[data-science-plot]")!;
  const before = graph.innerHTML;
  fireEvent.change(angle, { target: { value: "90" } });
  expect(graph.innerHTML).not.toBe(before);
  expect(view.container.querySelector("[data-reading]")?.textContent).toContain("时延 0.00 μs");
  fireEvent.click(screen.getByRole("button", { name: "复位" }));
  expect(angle).toHaveValue("60");
  expect(view.container.querySelector("[data-science-plot]")!.innerHTML).toBe(before);
});

it("rejects incompatible analyses without mutating data or rendering input as markup", () => {
  const { container } = render(<Science spec={{ mode: "line", title: "<svg onload=alert(1)>", rows: [[1,2],[1,3]] }} />);
  const plot = container.querySelector("[data-science-plot]")!;
  expect(plot.querySelector("svg,script,foreignObject")).toBeNull();
  const before = plot.innerHTML;
  expect(screen.queryByRole("combobox", { name: "图形类型" })).toBeNull();
  expect(container.querySelector('input[type="file"]')).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "数据与说明" }));
  const kind = screen.getByRole("combobox", { name: "图形类型" });
  fireEvent.change(kind, { target: { value: "spectrum" } });
  expect(screen.getByRole("alert")).toHaveTextContent("已保留原图");
  expect(kind).toHaveValue("line");
  expect(plot.innerHTML).toBe(before);
});

it("auto-loads signed container CSV, verifies SHA-256, exposes script download, and exports provenance JSON", async () => {
  const csv = "t (s),V\n0,0.5\n1,1.25\n2,2.1\n";
  const bytes = new TextEncoder().encode(csv);
  const expectedSha = (await sha256Hex(bytes))!;
  const sign = vi.fn(async (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, `/signed/${p.split("/").pop()}`])),
  );
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    expect(String(url)).toBe("/signed/fit.csv");
    return new Response(bytes, { status: 200, headers: { "content-type": "text/csv" } });
  });

  const code = `root = Col([v])\nv = Science("实验拟合","line",[],["时间 (s)","电压 (V)"],[],"Python 实算","generated/fit.csv","generated/fit.py","${expectedSha}")`;
  const { container } = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <OpenUiBlock code={code} />
    </MediaSignProvider>,
  );

  await waitFor(() => expect(container.querySelector("[data-science-plot]")).not.toBeNull());
  expect(sign).toHaveBeenCalledWith(["/home/agent/.openclaude/generated/fit.csv"]);
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-source]")?.textContent).toContain("fit.csv");
  expect(container.querySelector('[data-sha256-status="matched"]')).toHaveTextContent("实算数据已核验 · SHA-256 匹配");

  expect(container.querySelector('input[type="file"], [data-script-download], [data-provenance]')).toBeNull();
  expect(screen.queryByRole("button", { name: "科研工作台" })).toBeNull();
  expect(screen.queryByRole("button", { name: "导出" })).toBeNull();
  expect(sign).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "数据与说明" }));
  expect(container.querySelector('input[type="file"]')).toBeNull();
  expect(screen.getByRole("button", { name: "科研工作台" })).toBeVisible();
  await waitFor(() => expect(container.querySelector("[data-script-download]")).toHaveAttribute("href", "/signed/fit.py"));
  expect(container.querySelector("[data-script-download]")).toHaveAttribute("download", "fit.py");

  const prov = container.querySelector("[data-provenance]")!;
  expect(prov.textContent).toContain("generated/fit.csv");
  expect(prov.textContent).toContain("generated/fit.py");
  expect(prov.textContent).toContain(expectedSha);

  let exportedBlob: Blob | null = null;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn((b: Blob) => {
    exportedBlob = b;
    return "blob:science-json";
  });
  URL.revokeObjectURL = vi.fn();
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    fireEvent.change(screen.getByRole("combobox", { name: "导出格式" }), { target: { value: "json" } });
    fireEvent.click(screen.getByRole("button", { name: "导出" }));
    await waitFor(() => expect(exportedBlob).not.toBeNull());
    const exportedText = await exportedBlob!.text();
    const restored = restore(exportedText);
    expect(restored.provenance).toEqual({
      dataPath: "/home/agent/.openclaude/generated/fit.csv",
      scriptPath: "/home/agent/.openclaude/generated/fit.py",
      dataSha256: expectedSha,
    });
    expect(restored.input?.rows).toEqual([[0, 0.5], [1, 1.25], [2, 2.1]]);
  } finally {
    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

it("flags SHA-256 mismatch without blocking visualization and stays quiet when hash is omitted", async () => {
  const bytes = new TextEncoder().encode("x,y\n1,2\n2,4\n");
  const sign = vi.fn(async (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, `/signed/${p.split("/").pop()}`])),
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes, { status: 200 }));

  const mismatchView = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "校验失配", mode: "line", dataPath: "generated/changed.csv", dataSha256: "0".repeat(64) }} />
    </MediaSignProvider>,
  );
  await waitFor(() => expect(mismatchView.container.querySelector("[data-science-plot]")).not.toBeNull());
  expect(mismatchView.container.querySelector('[data-sha256-status="mismatch"]')).toHaveTextContent("数据已变更 · SHA-256 不一致");
  cleanup();

  const surfaceJson = snapshot(initial({ title: "曲面", mode: "surface" }));
  const jsonBytes = new TextEncoder().encode(surfaceJson);
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(jsonBytes, { status: 200 }));
  const quietView = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "曲面", mode: "surface", dataPath: "uploads/surface.json" }} />
    </MediaSignProvider>,
  );
  await waitFor(() => expect(quietView.container.querySelector("[data-science-plot]")).not.toBeNull());
  expect(quietView.container.querySelector("[data-sha256-status]")).toBeNull();
  expect(quietView.container.querySelector("[data-source]")?.textContent).toBeTruthy();
});

it.each([
  "https://example.invalid/a.csv",
  "//other.org/a.csv",
  "/api/file?path=/etc/passwd",
  "generated/../secret.csv",
  "generated/%2e%2e/a.csv",
  "generated/payload.exe",
  "generated/run.py",
])("silently rejects unsafe dataPath without signing or fetching: %s", (badPath) => {
  const sign = vi.fn(async () => ({}));
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const { container } = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "非法路径", mode: "line", dataPath: badPath }} />
    </MediaSignProvider>,
  );
  expect(screen.getByRole("alert")).toHaveTextContent("数据路径不受支持");
  expect(screen.getByRole("alert")).toHaveTextContent("在对话里");
  expect(container.querySelector('input[type="file"]')).toBeNull();
  expect(screen.queryByRole("button", { name: /导入|打开文件/ })).toBeNull();
  expect(container.querySelector("[data-science-plot]")).toBeNull();
  expect(sign).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("ignores invalid scriptPath without failing valid dataPath", async () => {
  const bytes = new TextEncoder().encode("x,y\n1,2\n2,3\n");
  const sign = vi.fn(async (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, `/signed/${p.split("/").pop()}`])),
  );
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(bytes, { status: 200 }));
  const { container } = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "有效数据", mode: "line", dataPath: "generated/ok.csv", scriptPath: "https://evil.invalid/a.py" }} />
    </MediaSignProvider>,
  );
  await waitFor(() => expect(container.querySelector("[data-science-plot]")).not.toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "数据与说明" }));
  expect(container.querySelector("[data-script-download]")).toBeNull();
  expect(sign).toHaveBeenCalledTimes(1);
  expect(sign).toHaveBeenCalledWith(["/home/agent/.openclaude/generated/ok.csv"]);
});

it("recovers via retry after fetch error and aborts in-flight fetch on unmount", async () => {
  const bytes = new TextEncoder().encode("t,v\n0,1\n1,2\n");
  const sign = vi.fn(async (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, `/signed/${p.split("/").pop()}`])),
  );
  let attempt = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    attempt += 1;
    if (attempt === 1) return new Response("err", { status: 500 });
    return new Response(bytes, { status: 200 });
  });

  const view = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "重试测试", mode: "line", dataPath: "generated/retry.csv" }} />
    </MediaSignProvider>,
  );
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("数据加载失败"));
  expect(screen.getByRole("alert")).not.toHaveTextContent("HTTP 500");
  expect(screen.getByRole("alert")).toHaveTextContent("在对话里");
  expect(view.container.querySelector('input[type="file"], [data-science-plot]')).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(view.container.querySelector("[data-science-plot]")).not.toBeNull());
  expect(attempt).toBe(2);
  cleanup();

  let capturedSignal: AbortSignal | undefined;
  vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
    capturedSignal = init?.signal ?? undefined;
    return new Promise<Response>((_resolve, reject) => {
      capturedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });
  const pending = render(
    <MediaSignProvider sign={sign} authKey="u3">
      <Science spec={{ title: "取消测试", mode: "line", dataPath: "generated/slow.csv" }} />
    </MediaSignProvider>,
  );
  await waitFor(() => expect(capturedSignal).toBeDefined());
  expect(pending.container.querySelector('input[type="file"], [data-science-plot]')).toBeNull();
  expect(capturedSignal!.aborted).toBe(false);
  pending.unmount();
  expect(capturedSignal!.aborted).toBe(true);
});
