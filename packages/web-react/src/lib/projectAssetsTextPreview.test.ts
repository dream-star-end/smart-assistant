import { afterEach, describe, expect, test, vi } from "vitest";
import { fetchTextPreview } from "./api";
import {
  buildTextPreviewRangeHeader,
  DEFAULT_TEXT_PREVIEW_MAX_BYTES,
  parseContentRange,
  readTextPreviewResponse,
  TextPreviewHttpError,
  trimIncompleteUtf8Tail,
} from "./projectAssetsTextPreview";

describe("projectAssetsTextPreview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("builds Range: bytes=0-204799 header by default", () => {
    expect(DEFAULT_TEXT_PREVIEW_MAX_BYTES).toBe(204_800);
    expect(buildTextPreviewRangeHeader()).toBe("bytes=0-204799");
    expect(buildTextPreviewRangeHeader(1024)).toBe("bytes=0-1023");
  });

  test("parses Content-Range headers for 206 and 416 responses", () => {
    expect(parseContentRange("bytes 0-204799/31457280")).toEqual({
      start: 0,
      end: 204_799,
      total: 31_457_280,
    });
    expect(parseContentRange("bytes 0-1023/*")).toEqual({
      start: 0,
      end: 1023,
      total: null,
    });
    expect(parseContentRange("bytes */0")).toEqual({
      start: null,
      end: null,
      total: 0,
    });
    expect(parseContentRange(null)).toBeNull();
  });

  test("trims incomplete trailing UTF-8 multibyte sequence at byte cap", () => {
    const encoder = new TextEncoder();
    const full = encoder.encode("你好世界"); // 4 chars * 3 bytes = 12 bytes
    // Cut right in the middle of "世" (byte 7 of 12 -> 2 chars + 1 incomplete byte)
    const cut = full.subarray(0, 7);
    const trimmed = trimIncompleteUtf8Tail(cut);
    expect(new TextDecoder().decode(trimmed)).toBe("你好");
    // Complete boundary stays untouched
    expect(new TextDecoder().decode(trimIncompleteUtf8Tail(full.subarray(0, 6)))).toBe("你好");
  });

  test("cancels ReadableStream early once maxBytes is reached without draining the full stream", async () => {
    const chunkSize = 64 * 1024;
    let pulledChunks = 0;
    const cancelSpy = vi.fn();

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks > 50) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize).fill(0x41)); // 'A'
      },
      cancel() {
        cancelSpy();
      },
    });

    const res = new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });

    const result = await readTextPreviewResponse(res, 200 * 1024);
    expect(result.truncated).toBe(true);
    expect(result.bytesRead).toBe(200 * 1024);
    expect(result.text.length).toBe(200 * 1024);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    // 200KB / 64KB = 3.125 chunks -> stops at 4th chunk instead of pulling all 50 chunks (~3.2MB)
    expect(pulledChunks).toBeLessThanOrEqual(5);
  });

  test("detects truncation accurately on 206 Partial Content via Content-Range", async () => {
    const body = new Uint8Array(1024).fill(0x61); // 1024 'a'
    const res = new Response(body, {
      status: 206,
      headers: {
        "Content-Type": "text/csv",
        "Content-Range": "bytes 0-1023/5242880",
        "Content-Length": "1024",
      },
    });

    const result = await readTextPreviewResponse(res, 1024);
    expect(result.truncated).toBe(true);
    expect(result.bytesRead).toBe(1024);
    expect(result.totalBytes).toBe(5_242_880);
  });

  test("marks complete 206 Partial Content response as not truncated", async () => {
    const body = new TextEncoder().encode("hello world!");
    const res = new Response(body, {
      status: 206,
      headers: {
        "Content-Type": "text/plain",
        "Content-Range": `bytes 0-${body.byteLength - 1}/${body.byteLength}`,
      },
    });

    const result = await readTextPreviewResponse(res, 200 * 1024);
    expect(result.truncated).toBe(false);
    expect(result.text).toBe("hello world!");
    expect(result.totalBytes).toBe(body.byteLength);
  });

  test("fetchTextPreview sends Range header, handles 416 empty file, and exposes status on 403/410", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("Range")).toBe("bytes=0-204799");
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": "bytes */0" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const empty = await fetchTextPreview("https://cdn.example.com/empty.log");
    expect(empty).toEqual({ text: "", truncated: false, bytesRead: 0, totalBytes: 0 });

    fetchMock.mockResolvedValueOnce(new Response("expired", { status: 410 }));
    await expect(fetchTextPreview("https://cdn.example.com/expired.log")).rejects.toMatchObject({
      name: TextPreviewHttpError.name,
      status: 410,
    });
  });
});
