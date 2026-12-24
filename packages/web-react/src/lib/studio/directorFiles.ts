import { UPLOAD_AUDIO_TYPES, UPLOAD_IMAGE_TYPES, UPLOAD_MAX_BYTES, studioApi } from "./api";
import type { AuthSession } from "../types";
import type { DirectorReference } from "./workflowTypes";

const MEDIA = [...UPLOAD_IMAGE_TYPES, ...UPLOAD_AUDIO_TYPES, "video/mp4", "video/webm"];
const DOCS = ["txt", "md", "srt", "vtt", "csv", "tsv", "json", "pdf", "docx", "pptx"];
export const DIRECTOR_FILE_TYPES = [...MEDIA, ...DOCS.map(ext => "." + ext)].join(",");
// Preflight mirrors the server's registered director attachment limits.
export const DIRECTOR_FILE_LIMIT = 6; // limit-registered: studio_director.attachments
export const DIRECTOR_IMAGE_LIMIT = 4; // limit-registered: studio_director.pictures
export const DIRECTOR_DOCUMENT_LIMIT = 24_000; // limit-registered: studio_director.document_chars
export const DIRECTOR_FILE_HINT = `每次最多 ${DIRECTOR_FILE_LIMIT} 个文件，含 ${DIRECTOR_IMAGE_LIMIT} 张图片。支持 PNG、JPEG、WebP、MP3、WAV、MP4、WebM、PDF、DOCX、PPTX、纯文本、CSV/TSV 和字幕。单个 25 MB，文档仅发送提取的文字，合计最多 ${DIRECTOR_DOCUMENT_LIMIT} 字。`;

function readBytes(file: File, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener("abort", abort, { once: true });
    reader.onloadend = () => signal.removeEventListener("abort", abort);
    reader.onabort = () => reject(new DOMException("已取消", "AbortError"));
    reader.onerror = () => reject(new Error("无法读取文件"));
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(file);
  });
}

function checked(text: string) {
  if (text.length > DIRECTOR_DOCUMENT_LIMIT) throw new Error(`文档超过 ${DIRECTOR_DOCUMENT_LIMIT} 字，请分段发送`);
  return text;
}

async function pdfText(bytes: Uint8Array, signal: AbortSignal) {
  const pdf = await import("pdfjs-dist");
  const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdf.GlobalWorkerOptions.workerSrc = worker.default;
  signal.throwIfAborted();
  const task = pdf.getDocument({ data: bytes });
  const abort = () => { void task.destroy(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const document = await task.promise;
    let text = "";
    for (let n = 1; n <= document.numPages; n++) {
      signal.throwIfAborted();
      const page = await document.getPage(n);
      const { items } = await page.getTextContent();
      text = checked(text + items.map(item => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("") + "\n");
      page.cleanup();
    }
    return text;
  } finally {
    signal.removeEventListener("abort", abort);
    if (!signal.aborted) await task.destroy();
  }
}

async function officeText(bytes: Uint8Array, signal: AbortSignal) {
  const { unzip } = await import("fflate");
  signal.throwIfAborted();
  // Read only the body, never macros, relationships, embedded files or external links.
  const max = 4 * 1024 * 1024;
  let total = 0;
  const xml = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    const cancel = unzip(bytes, {
      filter: ({ name, originalSize }) => {
        if (!/^(word\/document|ppt\/slides\/slide\d+)\.xml$/.test(name)) return false;
        total += originalSize;
        return total <= max;
      },
    }, (err, result) => {
      signal.removeEventListener("abort", abort);
      if (err || total > max) reject(new Error("文档无法解压或过大，请改用纯文本"));
      else resolve(result);
    });
    function abort() { cancel(); reject(new DOMException("已取消", "AbortError")); }
    signal.addEventListener("abort", abort, { once: true });
  });
  let text = "";
  for (const path of Object.keys(xml).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))) {
    signal.throwIfAborted();
    const source = new TextDecoder().decode(xml[path]);
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error("仅支持标准办公文档");
    const doc = new DOMParser().parseFromString(source, "application/xml");
    for (const line of Array.from(doc.getElementsByTagNameNS("*", "p"))) {
      const values = Array.from(line.getElementsByTagNameNS("*", "t"), t => t.textContent ?? "");
      text = checked(text + values.join("") + "\n");
    }
  }
  return text;
}

export async function prepareDirectorFile(
  auth: AuthSession, projectId: string, file: File, key: string, signal: AbortSignal,
): Promise<{ ref: DirectorReference; sha?: string }> {
  if (!file.size) throw new Error("不能发送空文件");
  if (file.size > UPLOAD_MAX_BYTES) throw new Error("单个文件不能超过 25 MB");
  const label = file.name.slice(0, 200);
  const ext = file.name.split(".").at(-1)?.toLowerCase() ?? "";
  const mime = file.type === "audio/x-wav" ? "audio/wav" : file.type;
  if (MEDIA.includes(mime)) {
    const upload = mime === file.type ? file : new File([file], label, { type: mime });
    const asset = await studioApi.uploadAsset(auth, projectId, upload, MEDIA, signal);
    if (!asset.blobSha) throw new Error("上传未完成，请重新选择文件");
    return { ref: { key, label: asset.name || label, kind: mime.split("/")[0]!, assetId: asset.id }, sha: asset.blobSha };
  }
  if (!DOCS.includes(ext) && !mime.startsWith("text/")) throw new Error("不支持该格式，请选择图片、音视频、PDF、DOCX、PPTX 或文本");
  const bytes = await readBytes(file, signal);
  let text: string;
  if (ext === "pdf") text = await pdfText(bytes, signal);
  else if (ext === "docx" || ext === "pptx") text = await officeText(bytes, signal);
  else {
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    try { text = new TextDecoder(utf16 ? "utf-16le" : "utf-8", { fatal: true }).decode(bytes); }
    catch { throw new Error("请将文档另存为 UTF-8 文本再发送"); }
  }
  signal.throwIfAborted();
  if (!text.trim() || text.includes("\0")) throw new Error("未读到正文，扫描件请改发图片");
  return { ref: { key, label, kind: "document", documentText: checked(text.trim()) } };
}
