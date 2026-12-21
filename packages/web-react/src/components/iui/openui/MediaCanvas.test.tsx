import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MediaSignProvider } from "../../../hooks/useSignedMedia";
import OpenUiBlock from "./OpenUiBlock";
import { localProgram } from "./program";
import { library } from "./library";

afterEach(cleanup);
const mount = (manifest: string) => {
  const sign = vi.fn(async (paths: string[]) => Object.fromEntries(paths.map(path => [path, "/signed/" + path.split("/").pop()])));
  const source = 'root = Col([MediaCanvas("回放",' + manifest + ')])';
  const view = render(<MediaSignProvider sign={sign} authKey="one"><OpenUiBlock code={source} /></MediaSignProvider>);
  return { ...view, sign };
};

it("renders positional OpenUI clips through the signer only on selection; seeks and updates captions", async () => {
  const { sign, container } = mount('[["image","generated/a.png","封面"],["video","uploads/b.mp4","演示",[[0,"开始"],[3,"结束"]]],["audio","generated/c.mp3","旁白"]]');
  expect(sign).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "图片 · 封面" }));
  expect(await screen.findByRole("img", { name: "封面" })).toHaveAttribute("src", "/signed/a.png");
  expect(sign).toHaveBeenCalledWith(["/home/agent/.openclaude/generated/a.png"]);
  fireEvent.click(screen.getByRole("button", { name: "视频 · 演示" }));
  await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src", "/signed/b.mp4"));
  expect(container.querySelector("img")).toBeNull();
  const video = container.querySelector("video")!;
  expect(video.autoplay).toBe(false);
  Object.defineProperty(video, "duration", { value: 5 });
  fireEvent.click(screen.getByText("字幕与时间点"));
  fireEvent.click(screen.getByRole("button", { name: /0:03/ }));
  expect(video.currentTime).toBe(3);
  fireEvent.timeUpdate(video);
  expect(container.querySelector("[data-oui-subtitle]")).toHaveTextContent("结束");
  fireEvent.click(screen.getByRole("button", { name: "音频 · 旁白" }));
  await waitFor(() => expect(container.querySelector("audio")).toHaveAttribute("src", "/signed/c.mp3"));
  expect(container.querySelector("video")).toBeNull();
  expect(sign).toHaveBeenCalledTimes(3);
});

it.each(["https://example.invalid/a.png", "//other.org/a.png", "/api/raw/a.png", "generated/../x.png",
  "uploads/a.svg", "generated/%2e%2e/a.png", "generated/a.png?token=leak", "/assets/demo.png", "uploads/hidden.mp3"])(
  "rejects unsafe or mismatched references without loading even siblings: %s", path => {
    const { sign, container } = mount(JSON.stringify([["image", "generated/a.png", "正常"], ["image", path, "非法"]]));
    expect(screen.getByText(/媒体清单无效/)).toBeVisible();
    expect(container.querySelector("button,img,audio,video")).toBeNull();
    expect(sign).not.toHaveBeenCalled();
  },
);

it("escapes captions and keeps a denied asset inert", async () => {
  const { container } = render(<OpenUiBlock code={'root = Col([MediaCanvas("回放",[["audio","generated/demo.mp3","旁白",[[0,"<script>alert(1)</script>"]]]])])'} />);
  fireEvent.click(screen.getByRole("button", { name: /旁白/ }));
  expect(screen.getByText("<script>alert(1)</script>")).toBeInTheDocument();
  expect(container.querySelector("audio,script")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("媒体暂不可用");
});

it("bounds the expanded media graph and rejects dynamic path substitution", () => {
  for (const program of [
    'root = Col([a,a])\na = MediaCanvas("回放",[["image","generated/a.png","图"]])',
    'root = Col([MediaCanvas("回放",[["image",$path,"图"]])])\n$path = "generated/a.png"',
  ]) expect(localProgram(program, false, library.components).kind).toBe("invalid");
});
