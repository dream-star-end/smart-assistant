/**
 * 详情面板「产出」页的数据源 —— 纯函数,只从会话自己的消息推导,不打后端(OCV5-372)。
 *
 *  - collectWorkTurns:会话按轮切分(user 消息开启新轮,与 collectPaneSteps 同口径),**不**像
 *    步骤页那样丢掉没有工具的轮:只回答了一段话的轮也是一轮,产出页要能翻到它。
 *  - collectTurnOutputs:一轮的产出 —— 改过的文件、回答里引用的图片 / 容器内文件、本机预览
 *    链接、查过的网页来源。
 *  - fileSnapshot:按会话里的 Write / Edit / apply_patch(add)回放出文件在某轮结束时的全文;
 *    回放不出来(中间有 shell 改写、Edit 对不上、只有 update diff)→ null,界面改读容器里的当前文件。
 */
import { isContainerPreviewUrl } from "@openclaude/protocol/containerPreview";
import { browserStepOf, isDeliverableShot } from "../../lib/chat/tool/browserSteps";
import type { ChatMessage } from "../../lib/chat/model";
import { asArr, asStr, normalizeToolForDisplay } from "../../lib/chat/tool/format";
import { parseWebSearchSources } from "../../lib/chat/tool/webSearchHits";
import { resolveToolStatus } from "../../lib/chat/tool/status";
import { type FileChange, collectFileChanges } from "../../lib/chat/workPane";
import type { WorkTurn } from "./workTurns";
import {
  DELIVERABLE_CATEGORY_LABEL,
  DELIVERABLE_CATEGORY_ORDER,
  type CategoryCount,
  type DeliverableCategory,
  type DeliverableFormat,
  type DeliverableMeta,
  classifyDeliverable,
  summarizeDeliverableCategories,
} from "./deliverablePreview";

export { type WorkTurn, collectWorkTurns, formatStepSummary, formatWorkTurnTitle, turnIndexOf } from "./workTurns";
export {
  DELIVERABLE_CATEGORY_LABEL,
  DELIVERABLE_CATEGORY_ORDER,
  classifyDeliverable,
  summarizeDeliverableCategories,
  type CategoryCount,
  type DeliverableCategory,
  type DeliverableFormat,
  type DeliverableMeta,
};

// ── 产出 ────────────────────────────────────────────────────────────────

export type OutputKind = "html" | "markdown" | "image" | "code" | "text" | "file";

export type OutputFile = {
  path: string;
  name: string;
  kind: OutputKind;
  /** 本轮对它的改动;只在回答里被提到(脚本生成的文件等)时为 undefined。 */
  change?: FileChange;
};

export type OutputMedia = { src: string; kind: "image" | "video" | "audio"; name: string };
export type OutputLink = { url: string; label: string };
export type OutputSource = { url: string; title: string; domain: string };

export type TurnOutputs = {
  files: OutputFile[];
  media: OutputMedia[];
  links: OutputLink[];
  sources: OutputSource[];
};

const IMG_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "mkv"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const MARKDOWN_EXT = new Set(["md", "markdown", "mdx"]);
const TEXT_EXT = new Set(["txt", "log", "csv", "tsv", "text", "rst", "ini", "conf", "srt", "vtt"]);
const CODE_EXT = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cc", "cpp", "hpp",
  "cs", "php", "sh", "bash", "zsh", "sql", "json", "yaml", "yml", "toml", "xml", "css", "scss", "less", "vue", "svelte",
  "lua", "r", "dart", "scala", "ex", "exs", "erl", "hs", "ml", "pl", "ps1", "dockerfile", "makefile", "gradle", "proto",
]);

export function extOf(path: string): string {
  const name = baseName(path).toLowerCase();
  if (name === "dockerfile" || name === "makefile") return name;
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1) : "";
}

export function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i >= 0 ? trimmed.slice(i + 1) : trimmed;
}

export function dirName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const i = trimmed.lastIndexOf("/");
  return i > 0 ? trimmed.slice(0, i) : "";
}

// 会话工作区前缀:/home/agent/.openclaude/workspace[/sessions/<id>]/… → 「工作区/…」。
const WORKSPACE_RE = /^\/(?:home\/agent|root)\/\.openclaude\/workspace(?:\/sessions\/[^/]+)?(?=\/|$)/;

/** 给人看的目录:会话工作区里的文件显示成相对工作区的目录;其它绝对路径原样。 */
export function displayDir(path: string): string {
  const dir = dirName(path);
  const m = WORKSPACE_RE.exec(dir);
  if (!m) return dir;
  const rest = dir.slice(m[0].length).replace(/^\//, "");
  return rest ? `工作区/${rest}` : "工作区";
}

export function outputKindOf(path: string): OutputKind {
  const ext = extOf(path);
  if (ext === "html" || ext === "htm") return "html";
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (IMG_EXT.has(ext)) return "image";
  if (CODE_EXT.has(ext)) return "code";
  if (TEXT_EXT.has(ext)) return "text";
  return "file";
}

export function mediaKindOf(path: string): OutputMedia["kind"] | null {
  const ext = extOf(path.replace(/[?#].*$/, ""));
  if (IMG_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  return null;
}

// 回答里的容器文件路径:与聊天区 MarkdownImpl 同口径 —— 行内 code 里的容器绝对路径,
// 但严格过滤构建静态碎片（如 /assets/styles-1VWWTp9J.css）、宿主机/系统不可读目录与内部缓存。
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const TEXT_PATH_RE = /(?:\/(?:home\/agent|root)\/\.openclaude)\/[^\s"'`<>，。、；：）)】」]+\.[A-Za-z0-9]{1,10}/g;
const URL_RE = /https?:\/\/[^\s"'`<>)\]）】」，。]+/g;

// 明显不是容器内用户可读交付物的静态构建路径 / 宿主机路径 / 系统路径前缀
const GHOST_PATH_PREFIX_RE =
  /^\/(?:api|assets|static|public|_next|__vite|@vite|@fs|chunks|media|opt|var|run|proc|sys|dev|etc|usr|bin|sbin|lib|lib64|boot|mnt|srv|snap|home\/agent\/\.local|home\/agent\/\.cache|root\/\.local|root\/\.cache)(?:\/|$)/i;
const GHOST_PATH_SEGMENT_RE =
  /(?:^|\/)(?:\.git|node_modules|\.playwright-cli|\.vite|\.next|\.nuxt|__pycache__|\.cache|dist\/assets|build\/assets)(?:\/|$)/i;
const HASHED_ASSET_FILE_RE =
  /(?:^|\/)(?:(?:styles|index|main|app|vendor|chunk|runtime|bundle|polyfill|entry)[\w-]*-[A-Za-z0-9_-]{6,}\.(?:css|js|mjs|cjs|map)|[^/]+\.(?:js|css)\.map|[^/]+\.map|favicon\.ico|robots\.txt|sitemap\.xml|manifest\.json|sw\.js|service-worker\.js)$/i;
const STATIC_ASSET_URL_RE =
  /\/assets\/|\.(?:css|js|mjs|cjs|map|woff2?|ttf|eot|otf|ico)(?:[?#]|$)/i;

/**
 * 判断回答文本中提取出的绝对路径是否是容器内真实可读的用户交付物路径。
 * 严格过滤 `/assets/styles-*.css`、`/assets/index-*.js`、`/opt/openclaude/...`、`/var/lib/docker/...`、
 * `/run/...`、`/etc/...`、`/proc/...`、`node_modules/...` 等幽灵路径或宿主机/系统路径。
 */
export function isDeliverableAnswerPath(raw: string): boolean {
  const s = raw.trim();
  if (!s.startsWith("/") || s.startsWith("//") || /\s/.test(s)) return false;
  if (!/\.[A-Za-z0-9]{1,10}$/.test(s)) return false;
  if (GHOST_PATH_PREFIX_RE.test(s)) return false;
  if (GHOST_PATH_SEGMENT_RE.test(s)) return false;
  if (HASHED_ASSET_FILE_RE.test(s)) return false;
  return true;
}

/** 判断容器回环 URL 是否适合展示在「本机预览」（排除静态构建资源 URL，如 http://127.0.0.1:.../assets/styles-*.css）。 */
export function isPreviewPageUrl(url: string): boolean {
  if (!isContainerPreviewUrl(url)) return false;
  return !STATIC_ASSET_URL_RE.test(url);
}

function answerRefs(text: string): { paths: string[]; urls: string[] } {
  const paths: string[] = [];
  const urls: string[] = [];
  for (const m of text.matchAll(INLINE_CODE_RE)) {
    const s = m[1].trim();
    if (/^https?:\/\//i.test(s)) urls.push(s);
    else if (isDeliverableAnswerPath(s)) paths.push(s);
  }
  for (const m of text.matchAll(TEXT_PATH_RE)) {
    if (isDeliverableAnswerPath(m[0])) paths.push(m[0]);
  }
  for (const m of text.matchAll(URL_RE)) urls.push(m[0].replace(/[.,;:!?]+$/, ""));
  return { paths, urls };
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function toolOutputText(m: ChatMessage): string {
  if (typeof m.output === "string" && m.output.trim()) return m.output;
  const tail = m.bashTail?.tail;
  return typeof tail === "string" ? tail : "";
}

function failed(m: ChatMessage): boolean {
  const kind = resolveToolStatus(normalizeToolForDisplay(m)).kind;
  return kind === "error" || kind === "blocked";
}

export function collectTurnOutputs(turn: WorkTurn): TurnOutputs {
  const files: OutputFile[] = collectFileChanges(turn.rows).map((change) => ({
    path: change.path,
    name: baseName(change.path),
    kind: outputKindOf(change.path),
    change,
  }));
  const seenFiles = new Set(files.map((f) => f.path));
  const media: OutputMedia[] = [];
  const seenMedia = new Set<string>();
  const links: OutputLink[] = [];
  const seenLinks = new Set<string>();
  const sources: OutputSource[] = [];
  const seenSources = new Set<string>();

  const addSource = (url: string, title: string) => {
    if (!/^https?:\/\//i.test(url) || seenSources.has(url) || isContainerPreviewUrl(url)) return;
    seenSources.add(url);
    sources.push({ url, title: title || domainOf(url), domain: domainOf(url) });
  };

  for (const m of turn.rows) {
    if (m.role === "tool") {
      const { name, input } = normalizeToolForDisplay(m);
      if (failed(m)) continue;
      // 浏览器截图存进交付目录 = 给用户的图(OCV5-374):这一步折在处理过程里,图在这里露出来。
      const browser = browserStepOf(m);
      if (browser) {
        for (const p of [...browser.shots, ...browser.requestedShots]) {
          if (!isDeliverableShot(p) || seenMedia.has(p)) continue;
          seenMedia.add(p);
          media.push({ src: p, kind: "image", name: baseName(p) });
        }
        continue;
      }
      if (name === "WebSearch") {
        for (const hit of parseWebSearchSources(toolOutputText(m))) addSource(hit.url, hit.title);
      } else if (name === "WebFetch") {
        addSource(asStr(input?.url), "");
      }
      continue;
    }
    if (m.role !== "assistant" || !m.text) continue;
    const { paths, urls } = answerRefs(m.text);
    for (const p of paths) {
      const kind = mediaKindOf(p);
      if (kind) {
        if (seenMedia.has(p)) continue;
        seenMedia.add(p);
        media.push({ src: p, kind, name: baseName(p) });
      } else if (!seenFiles.has(p)) {
        seenFiles.add(p);
        files.push({ path: p, name: baseName(p), kind: outputKindOf(p) });
      }
    }
    for (const u of urls) {
      if (isContainerPreviewUrl(u)) {
        if (!isPreviewPageUrl(u) || seenLinks.has(u)) continue;
        seenLinks.add(u);
        links.push({ url: u, label: u.replace(/^https?:\/\//i, "") });
      } else {
        const kind = mediaKindOf(u);
        if (kind === "image" && !seenMedia.has(u)) {
          seenMedia.add(u);
          media.push({ src: u, kind, name: baseName(u.replace(/[?#].*$/, "")) });
        }
      }
    }
  }
  // 图片文件直接进图片区,不在文件区重复出现。
  const imageFiles = files.filter((f) => f.kind === "image");
  for (const f of imageFiles) {
    if (!seenMedia.has(f.path)) {
      seenMedia.add(f.path);
      media.push({ src: f.path, kind: "image", name: f.name });
    }
  }
  return { files: files.filter((f) => f.kind !== "image"), media, links, sources };
}

export function outputCount(o: TurnOutputs): number {
  return o.files.length + o.media.length + o.links.length;
}

/** 汇总本轮所有成功代码变更的总新增/删除行数，供 Codex 文件目录总览头部展示。 */
export function turnTotalLineCounts(files: readonly OutputFile[]): { added: number; removed: number; hasCounts: boolean } {
  let added = 0;
  let removed = 0;
  let hasCounts = false;
  for (const f of files) {
    if (!f.change || f.change.hasCounts === false) continue;
    added += f.change.added;
    removed += f.change.removed;
    hasCounts = true;
  }
  return { added, removed, hasCounts };
}

// ── 主产物 ──────────────────────────────────────────────────────────────

export type HeroRef = { type: "file"; path: string } | { type: "media"; src: string };

const HERO_RANK: Record<OutputKind, number> = { html: 0, markdown: 1, image: 2, code: 3, text: 4, file: 5 };

/** 默认主产物:网页 > 文档 > 图片 > 改动最多的代码 / 文本 > 其余文件。失败的写入不选。 */
export function pickHero(o: TurnOutputs): HeroRef | null {
  const candidates = o.files.filter((f) => !f.change?.hasError || f.change.added + f.change.removed > 0);
  const ranked = [...candidates].sort((a, b) => {
    const r = HERO_RANK[a.kind] - HERO_RANK[b.kind];
    if (r !== 0) return r;
    const size = (f: OutputFile) => (f.change ? f.change.added + f.change.removed : 0);
    return size(b) - size(a);
  });
  const best = ranked[0];
  if (best && HERO_RANK[best.kind] < HERO_RANK.image) return { type: "file", path: best.path };
  const image = o.media.find((m) => m.kind === "image") ?? o.media[0];
  if (image) return { type: "media", src: image.src };
  return best ? { type: "file", path: best.path } : null;
}

// ── 文件全文回放 ────────────────────────────────────────────────────────

/**
 * 按会话消息回放某个文件在 `upTo`(含)这条消息之后的全文。宁缺毋错:回放不出**确定**结果就返回
 * null,界面改读容器里的当前文件。
 *  - 只认成功完成(status done)的 Write 全文、apply_patch add 全文、能精确对上的 Edit / MultiEdit;
 *    失败 / 受阻 / 取消的写入没有落盘,跳过;还在运行的写入结果未定 → 不可知。
 *  - 其它工具(Bash、脚本、子任务…)只要输入里提到这个文件(全路径或文件名),不论成败都可能
 *    改过它 → 不可知。命令不提文件名却改了它(脚本内部写)识别不了,这是剩余盲区。
 *  - 大记录定位桩(_payloadDeferred)看不到输入 → 不可知。
 */
export function fileSnapshot(messages: readonly ChatMessage[], path: string, upTo?: ChatMessage): string | null {
  let content: string | null = null;
  let known = false;
  const forget = () => {
    content = null;
    known = false;
  };
  const name0 = baseName(path);
  for (const m of messages) {
    if (m.role === "tool") {
      if (m._payloadDeferred === true) forget();
      else {
        const display = normalizeToolForDisplay(m);
        const { name, input } = display;
        const status = resolveToolStatus(display).kind;
        if (name === "Write" || name === "Edit" || name === "MultiEdit") {
          const patch = asArr(input?.changes).filter(
            (c): c is Record<string, unknown> => !!c && typeof c === "object" && !Array.isArray(c),
          );
          const touches =
            patch.length > 0
              ? patch.some((c) => (asStr(c.path) || asStr(input?.file_path)) === path)
              : (asStr(input?.file_path) || asStr(input?.path)) === path;
          if (touches && status === "running") forget();
          else if (touches && status === "done") {
            if (patch.length > 0) {
              for (const c of patch) {
                if ((asStr(c.path) || asStr(input?.file_path)) !== path) continue;
                const kind =
                  c.kind && typeof c.kind === "object" && !Array.isArray(c.kind)
                    ? asStr((c.kind as Record<string, unknown>).type)
                    : asStr(c.kind) || asStr(input?.kind);
                if (kind.toLowerCase() === "add") {
                  content = asStr(c.diff);
                  known = true;
                } else forget();
              }
            } else if (name === "Write") {
              content = asStr(input?.content);
              known = true;
            } else {
              const edits =
                name === "MultiEdit"
                  ? asArr(input?.edits).filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
                  : [input ?? {}];
              for (const e of edits) {
                if (!known || content === null) break;
                const oldStr = asStr(e.old_string);
                const newStr = asStr(e.new_string);
                if (!oldStr || !content.includes(oldStr)) {
                  forget();
                  break;
                }
                content = e.replace_all === true ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr);
              }
            }
          }
          // 失败 / 受阻 / 取消:没有落盘,不影响回放。
        } else if (known) {
          const text = typeof m.inputJson === "string" ? m.inputJson : JSON.stringify(input ?? m.inputJson ?? {});
          if (text.includes(path) || text.includes(name0)) forget();
        }
      }
    }
    if (upTo && (m === upTo || (!!upTo.id && m.id === upTo.id))) break;
  }
  return known ? content : null;
}

/**
 * 「读容器文件」回落的重读信号:会话里所有可能动过这个文件的工具行 —— 对它的写入、输入里提到它
 * 的任何命令(脚本可能在命令返回时才写)、看不到输入的大记录定位桩 —— 各自的 id 与完成 / 出错
 * 状态拼在一起。任何一行出现或跑完,指纹就变,卡片重读当前文件。
 */
export function fileTouchFingerprint(messages: readonly ChatMessage[], path: string): string {
  const name0 = baseName(path);
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role !== "tool") continue;
    let touches = m._payloadDeferred === true;
    if (!touches) {
      const { input } = normalizeToolForDisplay(m);
      const text = typeof m.inputJson === "string" ? m.inputJson : JSON.stringify(input ?? m.inputJson ?? {});
      touches = text.includes(path) || text.includes(name0);
    }
    if (touches) parts.push(`${m.id}:${m._completed ? 1 : 0}${m.error ? 1 : 0}`);
  }
  return parts.join("|");
}

// ── 摘要 ────────────────────────────────────────────────────────────────

export type TurnSummary = {
  status: "running" | "error" | "done";
  durationMs: number | null;
  steps: number;
  failedSteps: number;
};

export function turnSummary(turn: WorkTurn, running: boolean): TurnSummary {
  let end = turn.startedAt ?? null;
  for (const r of turn.rows) {
    const t = r.completedAt ?? r.ts;
    if (typeof t === "number" && (end === null || t > end)) end = t;
  }
  const failedSteps = turn.steps.filter(failed).length;
  const errored = turn.rows.some((r) => r.role === "assistant" && !!r._errorCode);
  return {
    status: running ? "running" : errored ? "error" : "done",
    durationMs: turn.startedAt !== undefined && end !== null && end >= turn.startedAt ? end - turn.startedAt : null,
    steps: turn.steps.length,
    failedSteps,
  };
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

export type OutputFileGroup = {
  category: DeliverableCategory;
  label: string;
  files: OutputFile[];
};

/** 将本轮产出文件按交付物类型（幻灯片 / 表格 / 文档 / PDF / 网页 / 代码 / 文件）归组。 */
export function groupOutputFiles(files: readonly OutputFile[]): OutputFileGroup[] {
  const map = new Map<DeliverableCategory, OutputFile[]>();
  for (const f of files) {
    const cat = classifyDeliverable(f.path).category;
    const list = map.get(cat);
    if (list) list.push(f);
    else map.set(cat, [f]);
  }
  const out: OutputFileGroup[] = [];
  for (const category of DELIVERABLE_CATEGORY_ORDER) {
    const list = map.get(category);
    if (list && list.length > 0) {
      out.push({ category, label: DELIVERABLE_CATEGORY_LABEL[category], files: list });
    }
  }
  return out;
}

function normalizePathForMatch(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").trim();
}

/** 判断两个交付物路径是否指向同一文件（完全一致、或相对/工作区前缀后缀一致）。 */
export function matchesOutputPath(candidate: string, target: string): boolean {
  const a = normalizePathForMatch(candidate);
  const b = normalizePathForMatch(target);
  if (!a || !b) return false;
  if (a === b) return true;
  // A delivery path pins an exact version. A relative filename from the
  // current turn can refer to a newer file and must not win the preview.
  if (a.includes("/.chat-delivery/") || b.includes("/.chat-delivery/")) return false;
  if (a.endsWith(`/${b}`) || b.endsWith(`/${a}`)) return true;
  return false;
}

/** 在多轮会话中按最新优先查找包含目标路径（文件或媒体）的轮次下标；找不到返回 -1。 */
export function findTurnIndexForPath(turns: readonly WorkTurn[], targetPath: string): number {
  const norm = normalizePathForMatch(targetPath);
  if (!norm) return -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    const out = collectTurnOutputs(turns[i]);
    if (
      out.files.some((f) => matchesOutputPath(f.path, norm)) ||
      out.media.some((m) => matchesOutputPath(m.src, norm))
    ) {
      return i;
    }
  }
  return -1;
}
