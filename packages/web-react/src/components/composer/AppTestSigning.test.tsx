import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AppTestSigning } from "./AppTestSigning";
import { readEvidence } from "./appEvidence";

afterEach(() => {
  cleanup(); vi.unstubAllGlobals();
});

function setup() {
  const req = { schema: "clarvy.sign/1", nonce: "a".repeat(32), target: "android",
    sourceSha256: "b".repeat(64), bytes: 42, expiresAt: Math.floor(Date.now()/1000)+240 };
  const sha256 = "c".repeat(64);
  const signature = { sourceSha256: req.sourceSha256, sha256, verified: true, bytes: 100,
    certificateSha256: "d".repeat(64) };
  const report = { schema: "clarvy.app/1", nonce: req.nonce, results: [
    { action: "sign", target: req.target, state: "signed", file: "test-signed.apk", signature,
      sourceSha256: req.sourceSha256, sha256, reason: "test" },
  ] };
  const stream = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
  const folder = { getFileHandle: vi.fn(async (name: string, opt?: { create?: boolean }) => {
    if (name === "ready.json" || name === "report.json") {
      return { getFile: async () => ({ size: 200, text: async () => JSON.stringify(name === "ready.json" ? req : report) }) };
    }
    if (name === "test-signed.apk") return { getFile: async () => ({ size: 100, arrayBuffer: vi.fn() }) };
    if (name === "approve-" + req.nonce + ".json" && opt?.create) return { createWritable: async () => stream };
    throw new DOMException("missing", "NotFoundError");
  }) };
  const picker = vi.fn(async () => folder);
  const digest = vi.fn(async () => new Uint8Array(32).fill(204).buffer);
  vi.stubGlobal("showDirectoryPicker", picker);
  vi.stubGlobal("crypto", { subtle: { digest } });
  render(<AppTestSigning />);
  expect(picker).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("选择签名输出目录"));
  return { req, stream, report, signature, picker, digest };
}

test("本机明确确认后仅写一次固定授权，核对产物摘要", async () => {
  const { req, stream, picker } = setup();
  const button = await screen.findByText("确认并测试签名");
  expect(picker).toHaveBeenCalledWith({mode: "readwrite"});
  expect(stream.write).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText(/文件摘要一致/);
  expect(stream.write).toHaveBeenCalledTimes(1);
  const { schema, nonce, target, sourceSha256 } = req;
  expect(JSON.parse(stream.write.mock.calls[0][0])).toEqual({ schema, nonce, target, sourceSha256 });
  expect(stream.close).toHaveBeenCalledOnce();
});

test("摘要被替换则不写确认", async () => {
  const { req, stream } = setup();
  const confirm = await screen.findByText("确认并测试签名");
  req.sourceSha256 = "d".repeat(64);
  fireEvent.click(confirm);
  await screen.findByText(/无法确认结果/);
  expect(stream.write).not.toHaveBeenCalled();
});

test("不接受过期请求", async () => {
  const { req } = setup();
  req.expiresAt = 1;
  await screen.findByText(/未连接/);
  expect(screen.queryByText("确认并测试签名")).toBeNull();
});

test.each(["nonce", "digest", "proof"])("不接受错配的报告或产物：%s", async (kind) => {
  const { report, signature, digest } = setup();
  if (kind === "nonce") report.nonce = "0".repeat(32);
  if (kind === "digest") digest.mockResolvedValue(new Uint8Array(32).buffer);
  if (kind === "proof") {
    signature.verified = false;
    expect(() => readEvidence(JSON.stringify(report))).toThrow();
  }
  fireEvent.click(await screen.findByText("确认并测试签名"));
  await screen.findByText(/无法确认结果/);
  expect(screen.queryByText(/文件摘要一致/)).toBeNull();
});
