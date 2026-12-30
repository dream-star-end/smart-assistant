import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { resetDesktopReleaseCacheForTest } from "../hooks/useDesktopRelease";
import { api } from "../lib/api";
import { CreateProjectDialog, LOCAL_FOLDER_PLACEHOLDER_NAME } from "./CreateProjectDialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetDesktopReleaseCacheForTest();
});

describe("CreateProjectDialog", () => {
  it("collects name, instructions, colour and files in one step", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    const onOpenChange = vi.fn();
    render(<CreateProjectDialog open onOpenChange={onOpenChange} onSubmit={onSubmit} />);
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: " 博士论文第三章 " } });
    fireEvent.change(screen.getByLabelText("项目指令"), { target: { value: "用学术中文写作" } });
    fireEvent.click(screen.getByRole("radio", { name: "绿" }));
    const file = new File(["# draft"], "第三章草稿.md", { type: "text/markdown" });
    fireEvent.change(screen.getByLabelText("选择项目文件"), { target: { files: [file] } });
    expect(screen.getByText("第三章草稿.md")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "创建并开始" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({
      name: "博士论文第三章",
      instructions: "用学术中文写作",
      color: "success",
    });
    expect(onSubmit.mock.calls[0][0].files.map((f: File) => f.name)).toEqual(["第三章草稿.md"]);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("a plain new project can start with a prefilled name (from the Ctrl/⌘K palette)", () => {
    render(<CreateProjectDialog open onOpenChange={() => {}} initialName="周报" onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(/名称/)).toHaveValue("周报");
    expect(screen.getByRole("button", { name: "创建并开始" })).toBeEnabled();
  });

  it("accepts 12,000 characters of project instructions but blocks the next character", async () => {
    const onSubmit = vi.fn().mockResolvedValue(true);
    render(<CreateProjectDialog open onOpenChange={() => {}} initialName="课题" onSubmit={onSubmit} />);
    const field = screen.getByLabelText("项目指令");
    const submit = screen.getByRole("button", { name: "创建并开始" });
    const instructions = "规".repeat(12_000);
    fireEvent.change(field, { target: { value: `${instructions}多` } });
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: instructions } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ instructions })));
  });

  it("an empty name cannot be submitted", () => {
    const onSubmit = vi.fn();
    render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={onSubmit} />);
    expect(screen.getByRole("button", { name: "创建并开始" })).toBeDisabled();
  });

  it("from a chat: the name is prefilled and the action says the chat moves in", () => {
    render(<CreateProjectDialog open onOpenChange={() => {}} fromSessionTitle="锂金属负极枝晶抑制机制" onSubmit={vi.fn()} />);
    expect(screen.getByLabelText(/名称/)).toHaveValue("锂金属负极枝晶抑制机制");
    expect(screen.getByRole("button", { name: "创建并移入" })).toBeEnabled();
    expect(screen.getByText("创建后，这条会话会移进新项目。")).toBeInTheDocument();
  });

  it("a failed create keeps the dialog open with the input", async () => {
    const onOpenChange = vi.fn();
    render(<CreateProjectDialog open onOpenChange={onOpenChange} onSubmit={vi.fn().mockResolvedValue(false)} />);
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "坏项目" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并开始" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "创建并开始" })).toBeEnabled());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/名称/)).toHaveValue("坏项目");
  });

  describe("local folder (desktop)", () => {
    const desktopUa = "Mozilla/5.0 (Macintosh) ClarvyDesktop/0.6.1 (darwin; arm64)";
    const asDesktop = () => vi.spyOn(navigator, "userAgent", "get").mockReturnValue(desktopUa);

    it("the web app offers no local folder option", () => {
      render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={vi.fn()} />);
      expect(screen.queryByRole("radiogroup", { name: "工作位置" })).toBeNull();
    });

    it("folder-first desktop: the cloud form no longer creates a local placeholder", () => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue("ClarvyDesktop/0.6.2 (win32; x64)");
      render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={vi.fn()} />);
      expect(screen.getByRole("dialog", { name: "新建云端项目" })).toBeInTheDocument();
      expect(screen.queryByRole("radiogroup", { name: "工作位置" })).toBeNull();
      expect(screen.queryByText("创建并选择文件夹")).toBeNull();
      expect(screen.getByRole("button", { name: "创建并开始" })).toBeDisabled();
    });

    it("legacy desktop: choosing a local folder allows an empty name, collapses cloud upload, and asks to name it after the folder", async () => {
      asDesktop();
      const onSubmit = vi.fn().mockResolvedValue(true);
      render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={onSubmit} />);
      const file = new File(["# draft"], "temp.md", { type: "text/markdown" });
      fireEvent.change(screen.getByLabelText("选择项目文件"), { target: { files: [file] } });
      fireEvent.click(screen.getByRole("radio", { name: "选择本机文件夹" }));
      expect(screen.queryByLabelText("选择项目文件")).toBeNull();
      expect(screen.getByTestId("create-project-local-files-note")).toHaveTextContent(
        "创建后将直接读写所选电脑文件夹内的全部文件，无需手动上传",
      );
      expect(screen.getByLabelText(/名称/)).toHaveAttribute("placeholder", "留空则使用文件夹名");
      fireEvent.click(screen.getByRole("button", { name: "创建并选择文件夹" }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({
        name: LOCAL_FOLDER_PLACEHOLDER_NAME,
        files: [],
        localFolder: { nameFromFolder: true },
      });
    });

    it("desktop: a typed name is kept and the folder does not rename it", async () => {
      asDesktop();
      const onSubmit = vi.fn().mockResolvedValue(true);
      render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={onSubmit} />);
      fireEvent.click(screen.getByRole("radio", { name: "选择本机文件夹" }));
      fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "官网改版" } });
      fireEvent.click(screen.getByRole("button", { name: "创建并选择文件夹" }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0]).toMatchObject({ name: "官网改版", localFolder: { nameFromFolder: false } });
    });

    it("desktop cloud project and “from a chat” stay plain cloud projects", async () => {
      asDesktop();
      const onSubmit = vi.fn().mockResolvedValue(true);
      const { unmount } = render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={onSubmit} />);
      fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "云端" } });
      fireEvent.click(screen.getByRole("button", { name: "创建并开始" }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
      expect(onSubmit.mock.calls[0][0].localFolder).toBeUndefined();
      unmount();
      render(<CreateProjectDialog open onOpenChange={() => {}} fromSessionTitle="会话" onSubmit={vi.fn()} />);
      expect(screen.queryByRole("radiogroup", { name: "工作位置" })).toBeNull();
    });
  });

  it("more than 20 files: keeps the first 20", () => {
    render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={vi.fn()} />);
    const files = Array.from({ length: 22 }, (_, i) => new File(["x"], `f${i}.txt`));
    fireEvent.change(screen.getByLabelText("选择项目文件"), { target: { files } });
    expect(screen.getAllByRole("button", { name: /^移除 f/ })).toHaveLength(20);
  });

  it("web: dropping a folder preserves project input while retrying an unavailable desktop download", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows NT 10.0; Win64; x64");
    const fileName = "Clarvy-Setup-0.7.0-x64.exe";
    const url = `https://claudeai.chat/desktop-downloads/0.7.0/${fileName}`;
    const win = { fileName, url, signed: true, sha256: "a".repeat(64), size: 3000 };
    const release = {
      version: "0.7.0", configured: true, publishedAt: null, notes: "",
      releasePageUrl: "https://github.com/dream-star-end/smart-assistant/releases/latest",
      platforms: { "win32-x64": win },
    };
    vi.spyOn(api, "getDesktopReleaseLatest")
      .mockResolvedValueOnce({ ...release, configured: false })
      .mockResolvedValueOnce(release);
    render(<CreateProjectDialog open onOpenChange={() => {}} onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/名称/), { target: { value: "本地文档" } });
    const dropzone = screen.getByText("点击或拖拽文件到这里");
    fireEvent.drop(dropzone, {
      dataTransfer: {
        items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true, name: "my-repo" }) }],
        files: [new File([""], "my-repo")],
      },
    });
    const hint = screen.getByTestId("create-project-folder-desktop-hint");
    expect(hint).toHaveTextContent("安装从简桌面版可直接关联整个本地文件夹");
    const retry = await screen.findByRole("button", { name: /暂无匹配的安装包.*重试/ });
    expect(hint.querySelector("a")).toBeNull();
    fireEvent.click(retry);
    const link = await screen.findByRole("link", { name: "下载桌面版" });
    expect(link).toHaveAttribute("href", url);
    expect(link).toHaveAttribute("download", fileName);
    expect(screen.getByLabelText(/名称/)).toHaveValue("本地文档");
  });
});
