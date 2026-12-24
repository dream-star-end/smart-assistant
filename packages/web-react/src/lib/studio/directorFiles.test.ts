import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createMemoryAuthSession } from "../authSession";
import { prepareDirectorFile } from "./directorFiles";

const auth = createMemoryAuthSession(() => {}, "test");
const read = async (file: File) =>
  (await prepareDirectorFile(auth, "project", file, "file:1", new AbortController().signal)).ref.documentText;

describe("Studio director documents", () => {
  it("reads ordered .docx paragraphs and .pptx slides, not unrelated embedded files", async () => {
    const xml = (name: string) => strToU8(`<doc xmlns:w="urn:test"><w:p><w:t>${name}</w:t></w:p></doc>`);
    const bytes = zipSync({
      "ppt/slides/slide10.xml": xml("十"),
      "ppt/slides/slide2.xml": xml("二"),
      "ppt/notesSlides/notesSlide1.xml": xml("备注"),
    });
    expect(await read(new File([new Uint8Array(bytes)], "分镜.pptx"))).toBe("二\n十");
    const word = zipSync({ "word/document.xml": xml("开场对白"), "word/media/file.xml": xml("附件") });
    expect(await read(new File([new Uint8Array(word)], "大纲.docx"))).toBe("开场对白");
  });
  it("does not send empty, oversized or unreadable files as instructions", async () => {
    await expect(read(new File(["\0\0"], "test.txt"))).rejects.toThrow("正文");
    await expect(read(new File(["字".repeat(24001)], "test.txt"))).rejects.toThrow("分段");
    await expect(read(new File([], "test.docx"))).rejects.toThrow("空文件");
  });
});
