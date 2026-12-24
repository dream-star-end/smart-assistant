import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_DRAG_INTENT_EVENT } from "../lib/desktopClientEnv";
import { GlobalFileDropOverlay } from "./GlobalFileDropOverlay";
import {
  CLARVY_DROP_FILES_EVENT,
  registerComposerDropTarget,
} from "./composer/composerDropBus";

const originalUserAgent = navigator.userAgent;

function makeDragEvent(
  type: string,
  opts: {
    types?: string[];
    items?: Array<{ kind: string; webkitGetAsEntry?: () => { isDirectory: boolean; isFile: boolean } | null }>;
    files?: File[];
    relatedTarget?: EventTarget | null;
  } = {},
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(evt, "dataTransfer", {
    value: {
      types: opts.types ?? ["Files"],
      items: opts.items ?? [],
      files: opts.files ?? [],
      dropEffect: "none",
    },
    configurable: true,
  });
  if ("relatedTarget" in opts) {
    Object.defineProperty(evt, "relatedTarget", {
      value: opts.relatedTarget,
      configurable: true,
    });
  }
  return evt;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as Window & { __clarvyDesktopDragIntent?: unknown }).__clarvyDesktopDragIntent;
  Object.defineProperty(navigator, "userAgent", {
    value: originalUserAgent,
    configurable: true,
  });
});

describe("GlobalFileDropOverlay (U6 desktop folder semantics)", () => {
  it("Web 端零变化：即使带有目录项仍仅在存在对话输入区时展示「松手添加到当前对话」", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0",
      configurable: true,
    });
    const unregister = registerComposerDropTarget();
    try {
      render(<GlobalFileDropOverlay />);
      act(() => {
        window.dispatchEvent(
          makeDragEvent("dragenter", {
            items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }],
          }),
        );
      });
      const overlay = screen.getByTestId("global-file-drop-overlay");
      expect(overlay).toHaveAttribute("data-drop-kind", "file");
      expect(overlay).toHaveTextContent("松手添加到当前对话");
      expect(overlay).not.toHaveTextContent("松手关联为本机工作文件夹");
    } finally {
      unregister();
    }
  });

  it("桌面端拖入文件夹时显示「松手关联为本机工作文件夹」并放行 drop 给桌面 will-navigate 安全校验", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const delivered: File[][] = [];
    const onComposerDrop = (e: Event) => {
      delivered.push((e as CustomEvent<{ files: File[] }>).detail.files);
    };
    window.addEventListener(CLARVY_DROP_FILES_EVENT, onComposerDrop);
    try {
      render(<GlobalFileDropOverlay />);
      // 即使当前页面无活跃对话输入区，拖入文件夹仍展示本机工作文件夹语义蒙层
      act(() => {
        window.dispatchEvent(
          makeDragEvent("dragenter", {
            items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }],
          }),
        );
      });
      const overlay = screen.getByTestId("global-file-drop-overlay");
      expect(overlay).toHaveAttribute("data-drop-kind", "folder");
      expect(overlay).toHaveTextContent("松手关联为本机工作文件夹");

      // 松手时不 preventDefault、不把文件夹投递给对话附件上传器
      const dropEvt = makeDragEvent("drop", {
        items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, isFile: false }) }],
      });
      act(() => {
        window.dispatchEvent(dropEvt);
      });
      expect(dropEvt.defaultPrevented).toBe(false);
      expect(delivered).toHaveLength(0);
      expect(screen.queryByTestId("global-file-drop-overlay")).toBeNull();
    } finally {
      window.removeEventListener(CLARVY_DROP_FILES_EVENT, onComposerDrop);
    }
  });

  it("桌面端拖入普通文件仍显示「松手添加到当前对话」并递交对话附件，同时支持桌面桥 intent 事件", () => {
    Object.defineProperty(navigator, "userAgent", {
      value: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Electron/43.0.0 ClarvyDesktop/0.5.0 (win32; x64)",
      configurable: true,
    });
    const unregister = registerComposerDropTarget();
    const delivered: File[][] = [];
    const onComposerDrop = (e: Event) => {
      delivered.push((e as CustomEvent<{ files: File[] }>).detail.files);
    };
    window.addEventListener(CLARVY_DROP_FILES_EVENT, onComposerDrop);
    try {
      render(<GlobalFileDropOverlay />);
      const sample = new File(["hello"], "notes.md", { type: "text/markdown" });
      act(() => {
        window.dispatchEvent(
          makeDragEvent("dragenter", {
            items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) }],
            files: [sample],
          }),
        );
      });
      const overlay = screen.getByTestId("global-file-drop-overlay");
      expect(overlay).toHaveAttribute("data-drop-kind", "file");
      expect(overlay).toHaveTextContent("松手添加到当前对话");

      // 桌面桥发 directory 意图事件时实时切换为文件夹语义
      act(() => {
        (window as Window & { __clarvyDesktopDragIntent?: string }).__clarvyDesktopDragIntent = "directory";
        window.dispatchEvent(new CustomEvent(DESKTOP_DRAG_INTENT_EVENT, { detail: { kind: "directory" } }));
      });
      expect(screen.getByTestId("global-file-drop-overlay")).toHaveAttribute("data-drop-kind", "folder");

      // 恢复为普通文件并 drop
      act(() => {
        (window as Window & { __clarvyDesktopDragIntent?: string }).__clarvyDesktopDragIntent = "file";
        window.dispatchEvent(new CustomEvent(DESKTOP_DRAG_INTENT_EVENT, { detail: { kind: "file" } }));
      });
      const dropEvt = makeDragEvent("drop", {
        items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) }],
        files: [sample],
      });
      act(() => {
        window.dispatchEvent(dropEvt);
      });
      expect(dropEvt.defaultPrevented).toBe(true);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.[0]?.name).toBe("notes.md");
    } finally {
      window.removeEventListener(CLARVY_DROP_FILES_EVENT, onComposerDrop);
      unregister();
    }
  });
});
