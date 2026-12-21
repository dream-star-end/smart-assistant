import { common, Want } from '@kit.AbilityKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import photoAccessHelper from '@ohos.file.photoAccessHelper';
import {
  ChatMessage,
  InlineSpan,
  MarkdownBlock,
  MediaAttachment,
  ModelInfo,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  ToolItem
} from '../model/Models';
import { parseAssistantMarkdown, ParsedAssistant, parseInlineSpans } from '../model/MarkdownParser';
import { ClarvyStore } from '../storage/ClarvyStore';
import { ApiResult, ClarvyApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import {
  humanizeError,
  humanizeStageStatus,
  humanizeToolName,
  humanizeToolStatus
} from '../utils/HumanCopy';
import { triggerConfirmTap, triggerLightTap } from '../utils/Haptics';

const MAX_PARSE_CACHE_SIZE: number = 200;
const MAX_UPLOAD_BYTES: number = 20 * 1024 * 1024;

class QuickPromptCard {
  tag: string = '';
  title: string = '';
  desc: string = '';
  prompt: string = '';
}

class ParsedCacheEntry {
  text: string = '';
  streaming: boolean = false;
  parsed: ParsedAssistant = new ParsedAssistant();
}

const assistantParseCache: Map<string, ParsedCacheEntry> = new Map<string, ParsedCacheEntry>();
const assistantParseCacheOrder: string[] = [];

export function clearAssistantParseCache(): void {
  assistantParseCache.clear();
  assistantParseCacheOrder.length = 0;
}

function getCachedParsedAssistant(msg: ChatMessage): ParsedAssistant {
  const cacheKey: string = msg.id + '_' + msg.revision.toString();
  const existing: ParsedCacheEntry | undefined = assistantParseCache.get(cacheKey);
  if (existing !== undefined && existing.text === msg.text && existing.streaming === msg.streaming) {
    return existing.parsed;
  }
  const parsed: ParsedAssistant = parseAssistantMarkdown(msg.text);
  const entry: ParsedCacheEntry = new ParsedCacheEntry();
  entry.text = msg.text;
  entry.streaming = msg.streaming;
  entry.parsed = parsed;
  if (!assistantParseCache.has(cacheKey)) {
    assistantParseCacheOrder.push(cacheKey);
  }
  assistantParseCache.set(cacheKey, entry);
  while (assistantParseCacheOrder.length > MAX_PARSE_CACHE_SIZE) {
    const oldestKey: string | undefined = assistantParseCacheOrder.shift();
    if (oldestKey !== undefined) {
      assistantParseCache.delete(oldestKey);
    }
  }
  return parsed;
}

interface UiKvEntryJson {
  key?: string;
  label?: string;
  name?: string;
  value?: string | number | boolean;
  text?: string;
  desc?: string;
}

interface UiStatEntryJson {
  label?: string;
  title?: string;
  name?: string;
  value?: string | number;
  number?: string | number;
  delta?: string | number;
  change?: string | number;
  trend?: string;
  unit?: string;
  desc?: string;
  subtitle?: string;
}

interface UiStepEntryJson {
  title?: string;
  label?: string;
  name?: string;
  desc?: string;
  description?: string;
  detail?: string;
  text?: string;
  status?: string;
}

interface UiCardEntryJson {
  title?: string;
  label?: string;
  name?: string;
  subtitle?: string;
  desc?: string;
  description?: string;
  text?: string;
  badge?: string;
  tag?: string;
  meta?: string;
  value?: string | number;
}

interface UiTableColObjJson {
  key?: string;
  label?: string;
  title?: string;
  name?: string;
}

interface UiPayloadJson {
  type?: string;
  title?: string;
  name?: string;
  subtitle?: string;
  summary?: string;
  text?: string;
  content?: string;
  message?: string;
  body?: string;
  variant?: string;
  tone?: string;
  level?: string;
  route?: string;
  path?: string;
  items?: UiKvEntryJson[];
  rows?: string[][];
  pairs?: UiKvEntryJson[];
  stats?: UiStatEntryJson[];
  metrics?: UiStatEntryJson[];
  steps?: UiStepEntryJson[];
  cards?: UiCardEntryJson[];
  headers?: string[];
  columns?: string[];
}

interface UiPayloadStatAltJson {
  items?: UiStatEntryJson[];
}

interface UiPayloadStepAltJson {
  items?: UiStepEntryJson[];
}

interface UiPayloadCardAltJson {
  items?: UiCardEntryJson[];
}

interface UiPayloadKvRowsAltJson {
  rows?: UiKvEntryJson[];
}

interface UiPayloadColObjAltJson {
  columns?: UiTableColObjJson[];
}

class UiKvItem {
  label: string = '';
  value: string = '';
}

class UiStatItem {
  label: string = '';
  value: string = '';
  delta: string = '';
}

class UiStepItem {
  title: string = '';
  desc: string = '';
  status: string = '';
}

class UiSubCardItem {
  title: string = '';
  desc: string = '';
  badge: string = '';
}

class ParsedUiCard {
  kind: string = 'summary'; // 'streaming_placeholder' | 'callout' | 'kv' | 'stats' | 'steps' | 'cards' | 'table' | 'summary'
  rawType: string = '';
  title: string = '';
  subtitle: string = '';
  body: string = '';
  tone: string = 'info';
  kvItems: UiKvItem[] = [];
  statItems: UiStatItem[] = [];
  stepItems: UiStepItem[] = [];
  cardItems: UiSubCardItem[] = [];
  tableHeaders: string[] = [];
  tableRows: string[][] = [];
  workbenchPath: string = '/';
}

function safeStr(v: string | undefined): string {
  return v !== undefined && typeof v === 'string' ? v.trim() : '';
}

function safeValStr(v: string | number | boolean | undefined): string {
  if (v === undefined || v === null) {
    return '';
  }
  if (typeof v === 'string') {
    return v.trim();
  }
  if (typeof v === 'number') {
    return v.toString();
  }
  if (typeof v === 'boolean') {
    return v ? '是' : '否';
  }
  return '';
}

function firstNonEmpty(a: string, b: string, c: string = ''): string {
  if (a.length > 0) {
    return a;
  }
  if (b.length > 0) {
    return b;
  }
  return c;
}

function parseUiCardBlock(block: MarkdownBlock): ParsedUiCard {
  const card: ParsedUiCard = new ParsedUiCard();
  const blockUiType: string = block.uiType.trim().toLowerCase();
  card.rawType = blockUiType;

  if (
    blockUiType === 'streaming_placeholder' ||
    blockUiType === 'streaming' ||
    blockUiType === 'loading'
  ) {
    card.kind = 'streaming_placeholder';
    card.title = '正在生成交互视图…';
    return card;
  }

  const rawJson: string = block.uiPayloadJson.trim().length > 0 ? block.uiPayloadJson.trim() : block.text.trim();

  if (block.type === 'openui' || block.language.toLowerCase() === 'openui') {
    card.kind = 'summary';
    card.rawType = 'openui';
    card.title = '交互视图';
    card.subtitle = '该视图包含丰富的交互式布局，可在工作台中获得完整体验';
    if (rawJson.startsWith('{')) {
      try {
        const obj: UiPayloadJson = JSON.parse(rawJson) as UiPayloadJson;
        const t: string = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
        if (t.length > 0) {
          card.title = t;
        }
        const sub: string = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));
        if (sub.length > 0) {
          card.subtitle = sub;
        }
        const p: string = firstNonEmpty(safeStr(obj.route), safeStr(obj.path));
        if (p.length > 0 && p.startsWith('/')) {
          card.workbenchPath = p;
        }
      } catch (_err) {
        // Ignore parse failures and keep clean summary fallback
      }
    }
    return card;
  }

  if (rawJson.length === 0 || !rawJson.startsWith('{')) {
    card.kind = 'summary';
    card.title = '交互视图';
    card.subtitle = '可在工作台中查看完整交互内容';
    return card;
  }

  try {
    const obj: UiPayloadJson = JSON.parse(rawJson) as UiPayloadJson;
    const resolvedType: string = firstNonEmpty(blockUiType, safeStr(obj.type).toLowerCase());
    card.rawType = resolvedType;
    card.title = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
    card.subtitle = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));
    const routePath: string = firstNonEmpty(safeStr(obj.route), safeStr(obj.path));
    if (routePath.length > 0 && routePath.startsWith('/')) {
      card.workbenchPath = routePath;
    }

    if (resolvedType === 'callout' || resolvedType === 'alert' || resolvedType === 'notice') {
      card.kind = 'callout';
      card.tone = firstNonEmpty(safeStr(obj.tone), safeStr(obj.variant), safeStr(obj.level)).toLowerCase();
      if (card.tone.length === 0) {
        card.tone = 'info';
      }
      card.body = firstNonEmpty(
        safeStr(obj.body),
        safeStr(obj.content),
        firstNonEmpty(safeStr(obj.text), safeStr(obj.message))
      );
      if (card.title.length === 0 && card.body.length === 0) {
        card.body = card.subtitle;
      }
      return card;
    }

    if (resolvedType === 'kv' || resolvedType === 'key_value' || resolvedType === 'keyvalue') {
      card.kind = 'kv';
      const rowsAlt: UiPayloadKvRowsAltJson = JSON.parse(rawJson) as UiPayloadKvRowsAltJson;
      const src: UiKvEntryJson[] = obj.items !== undefined && Array.isArray(obj.items)
        ? obj.items
        : (obj.pairs !== undefined && Array.isArray(obj.pairs)
          ? obj.pairs
          : (rowsAlt.rows !== undefined && Array.isArray(rowsAlt.rows) ? rowsAlt.rows : []));
      for (let i: number = 0; i < src.length; i++) {
        const row: UiKvEntryJson = src[i];
        const kv: UiKvItem = new UiKvItem();
        kv.label = firstNonEmpty(safeStr(row.label), safeStr(row.key), safeStr(row.name));
        kv.value = firstNonEmpty(safeValStr(row.value), safeStr(row.text), safeStr(row.desc));
        if (kv.label.length > 0 || kv.value.length > 0) {
          card.kvItems.push(kv);
        }
      }
      if (card.kvItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'stats' || resolvedType === 'metrics' || resolvedType === 'kpi') {
      card.kind = 'stats';
      const statAlt: UiPayloadStatAltJson = JSON.parse(rawJson) as UiPayloadStatAltJson;
      const src: UiStatEntryJson[] = obj.stats !== undefined && Array.isArray(obj.stats)
        ? obj.stats
        : (obj.metrics !== undefined && Array.isArray(obj.metrics)
          ? obj.metrics
          : (statAlt.items !== undefined && Array.isArray(statAlt.items) ? statAlt.items : []));
      for (let i: number = 0; i < src.length; i++) {
        const s: UiStatEntryJson = src[i];
        const item: UiStatItem = new UiStatItem();
        item.label = firstNonEmpty(safeStr(s.label), safeStr(s.title), safeStr(s.name));
        const val: string = firstNonEmpty(safeValStr(s.value), safeValStr(s.number));
        const unit: string = safeStr(s.unit);
        item.value = unit.length > 0 ? val + ' ' + unit : val;
        item.delta = firstNonEmpty(safeValStr(s.delta), safeValStr(s.change), firstNonEmpty(safeStr(s.trend), safeStr(s.desc)));
        if (item.label.length > 0 || item.value.length > 0) {
          card.statItems.push(item);
        }
      }
      if (card.statItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'steps' || resolvedType === 'timeline') {
      card.kind = 'steps';
      const stepAlt: UiPayloadStepAltJson = JSON.parse(rawJson) as UiPayloadStepAltJson;
      const src: UiStepEntryJson[] = obj.steps !== undefined && Array.isArray(obj.steps)
        ? obj.steps
        : (stepAlt.items !== undefined && Array.isArray(stepAlt.items) ? stepAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const st: UiStepEntryJson = src[i];
        const item: UiStepItem = new UiStepItem();
        item.title = firstNonEmpty(safeStr(st.title), safeStr(st.label), safeStr(st.name));
        item.desc = firstNonEmpty(safeStr(st.desc), safeStr(st.description), firstNonEmpty(safeStr(st.detail), safeStr(st.text)));
        item.status = safeStr(st.status).toLowerCase();
        if (item.title.length > 0 || item.desc.length > 0) {
          card.stepItems.push(item);
        }
      }
      if (card.stepItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'cards' || resolvedType === 'grid' || resolvedType === 'list') {
      card.kind = 'cards';
      const cardAlt: UiPayloadCardAltJson = JSON.parse(rawJson) as UiPayloadCardAltJson;
      const src: UiCardEntryJson[] = obj.cards !== undefined && Array.isArray(obj.cards)
        ? obj.cards
        : (cardAlt.items !== undefined && Array.isArray(cardAlt.items) ? cardAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const sc: UiCardEntryJson = src[i];
        const item: UiSubCardItem = new UiSubCardItem();
        item.title = firstNonEmpty(safeStr(sc.title), safeStr(sc.label), safeStr(sc.name));
        item.desc = firstNonEmpty(safeStr(sc.desc), safeStr(sc.description), firstNonEmpty(safeStr(sc.subtitle), safeStr(sc.text)));
        item.badge = firstNonEmpty(safeStr(sc.badge), safeStr(sc.tag), firstNonEmpty(safeStr(sc.meta), safeValStr(sc.value)));
        if (item.title.length > 0 || item.desc.length > 0) {
          card.cardItems.push(item);
        }
      }
      if (card.cardItems.length > 0) {
        return card;
      }
    }

    if (resolvedType === 'table') {
      card.kind = 'table';
      const headers: string[] = [];
      if (obj.headers !== undefined && Array.isArray(obj.headers)) {
        for (let i: number = 0; i < obj.headers.length; i++) {
          headers.push(safeValStr(obj.headers[i]));
        }
      } else if (obj.columns !== undefined && Array.isArray(obj.columns)) {
        const colObjAlt: UiPayloadColObjAltJson = JSON.parse(rawJson) as UiPayloadColObjAltJson;
        for (let i: number = 0; i < obj.columns.length; i++) {
          const colVal: string = obj.columns[i];
          if (typeof colVal === 'string') {
            headers.push(colVal.trim());
          } else if (colObjAlt.columns !== undefined && i < colObjAlt.columns.length) {
            const co: UiTableColObjJson = colObjAlt.columns[i];
            headers.push(firstNonEmpty(safeStr(co.label), safeStr(co.title), firstNonEmpty(safeStr(co.name), safeStr(co.key))));
          }
        }
      }
      card.tableHeaders = headers;
      if (obj.rows !== undefined && Array.isArray(obj.rows)) {
        for (let r: number = 0; r < obj.rows.length; r++) {
          const rowArr: string[] = obj.rows[r];
          if (Array.isArray(rowArr)) {
            const cleanRow: string[] = [];
            for (let c: number = 0; c < rowArr.length; c++) {
              cleanRow.push(safeValStr(rowArr[c]));
            }
            card.tableRows.push(cleanRow);
          }
        }
      }
      if (card.tableHeaders.length > 0 || card.tableRows.length > 0) {
        return card;
      }
    }

    // Fallback: chart or unknown ui_card type -> clean summary card
    card.kind = 'summary';
    if (card.title.length === 0) {
      card.title = resolvedType === 'chart' ? '数据图表' : '交互视图';
    }
    if (card.subtitle.length === 0) {
      card.subtitle = resolvedType === 'chart'
        ? '该图表支持交互缩放与筛选，可在工作台中查看完整效果'
        : '点击下方按钮在工作台中查看完整交互内容';
    }
    return card;
  } catch (_err) {
    card.kind = 'summary';
    card.title = blockUiType === 'chart' ? '数据图表' : '交互视图';
    card.subtitle = '点击下方按钮在工作台中查看完整交互内容';
    return card;
  }
}

function isImageAttachment(att: MediaAttachment): boolean {
  if (att.kind === 'image') {
    return true;
  }
  return att.mimeType.toLowerCase().startsWith('image/');
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) {
    return '';
  }
  if (bytes < 1024) {
    return bytes.toString() + ' B';
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + ' KB';
  }
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function extractFilenameFromUri(uri: string, forceImage: boolean): string {
  let clean: string = uri;
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  const slashIdx: number = clean.lastIndexOf('/');
  let rawName: string = slashIdx >= 0 ? clean.substring(slashIdx + 1) : clean;
  try {
    rawName = decodeURIComponent(rawName);
  } catch (_err) {
    // Keep rawName if URI decoding fails
  }
  rawName = rawName.trim();
  if (rawName.length === 0) {
    return forceImage
      ? 'image_' + (Date.now() % 100000).toString() + '.jpg'
      : 'file_' + (Date.now() % 100000).toString() + '.bin';
  }
  if (forceImage && rawName.indexOf('.') < 0) {
    return rawName + '.jpg';
  }
  return rawName;
}

function guessMimeTypeFromName(filename: string, forceImage: boolean): string {
  const lower: string = filename.toLowerCase();
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  if (lower.endsWith('.webp')) {
    return 'image/webp';
  }
  if (lower.endsWith('.gif')) {
    return 'image/gif';
  }
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) {
    return 'image/heic';
  }
  if (lower.endsWith('.pdf')) {
    return 'application/pdf';
  }
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return 'text/markdown';
  }
  if (lower.endsWith('.txt') || lower.endsWith('.log')) {
    return 'text/plain';
  }
  if (lower.endsWith('.json')) {
    return 'application/json';
  }
  if (lower.endsWith('.csv')) {
    return 'text/csv';
  }
  if (lower.endsWith('.doc')) {
    return 'application/msword';
  }
  if (lower.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lower.endsWith('.xls')) {
    return 'application/vnd.ms-excel';
  }
  if (lower.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  return forceImage ? 'image/jpeg' : 'application/octet-stream';
}

class UriReadResult {
  ok: boolean = false;
  oversized: boolean = false;
  buffer: ArrayBuffer = new ArrayBuffer(0);
  errorMsg: string = '';
}

function readUriToArrayBuffer(uri: string): UriReadResult {
  const result: UriReadResult = new UriReadResult();
  let openedFile: fileIo.File | null = null;
  try {
    openedFile = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
    const stat: fileIo.Stat = fileIo.statSync(openedFile.fd);
    const size: number = stat.size;
    if (size <= 0) {
      result.errorMsg = '文件内容为空';
      return result;
    }
    if (size > MAX_UPLOAD_BYTES) {
      result.oversized = true;
      result.errorMsg = '文件超过 20MB 限制';
      return result;
    }
    const targetBuf: ArrayBuffer = new ArrayBuffer(size);
    const targetView: Uint8Array = new Uint8Array(targetBuf);
    const chunkSize: number = size < 262144 ? size : 262144;
    const chunkBuf: ArrayBuffer = new ArrayBuffer(chunkSize);
    const chunkView: Uint8Array = new Uint8Array(chunkBuf);
    let totalRead: number = 0;
    while (totalRead < size) {
      const bytesRead: number = fileIo.readSync(openedFile.fd, chunkBuf);
      if (bytesRead <= 0) {
        break;
      }
      const copyLen: number = (totalRead + bytesRead) <= size ? bytesRead : (size - totalRead);
      targetView.set(chunkView.subarray(0, copyLen), totalRead);
      totalRead += copyLen;
    }
    if (totalRead <= 0) {
      result.errorMsg = '读取文件失败';
      return result;
    }
    result.ok = true;
    result.buffer = totalRead === size ? targetBuf : targetBuf.slice(0, totalRead);
    return result;
  } catch (err) {
    const e: BusinessError = err as BusinessError;
    result.errorMsg = e.message !== undefined && e.message.length > 0 ? e.message : '读取文件失败';
    return result;
  } finally {
    if (openedFile !== null) {
      try {
        fileIo.closeSync(openedFile);
      } catch (_closeErr) {
        // Ignore close errors
      }
    }
  }
}

function createQuickPrompts(): QuickPromptCard[] {
  const c1: QuickPromptCard = new QuickPromptCard();
  c1.tag = '效率';
  c1.title = '整理会议纪要';
  c1.desc = '提炼核心结论与待跟进事项';
  c1.prompt = '请帮我把接下来的会议内容整理成清晰的纪要，包含核心结论、关键决策和待办分工。';

  const c2: QuickPromptCard = new QuickPromptCard();
  c2.tag = '写作';
  c2.title = '润色邮件与文案';
  c2.desc = '调整语气表达，让沟通更得体清晰';
  c2.prompt = '请帮我润色一段对外沟通的邮件文案，要求语气礼貌专业、重点突出、简洁易读。';

  const c3: QuickPromptCard = new QuickPromptCard();
  c3.tag = '分析';
  c3.title = '梳理方案优劣';
  c3.desc = '对比关键维度，辅助做出清晰决策';
  c3.prompt = '请帮我从可行性、成本、周期与风险四个维度，对比两个备选方案的优劣并给出建议。';

  const c4: QuickPromptCard = new QuickPromptCard();
  c4.tag = '计划';
  c4.title = '拆解本周待办';
  c4.desc = '按优先级排序，规划每天推进节奏';
  c4.prompt = '请帮我把本周的主要工作目标拆解成可执行清单，按轻重缓急排出每日推进顺序。';

  return [c1, c2, c3, c4];
}

function encodeUtf8Bytes(input: string): ArrayBuffer {
  const bytes: number[] = [];
  for (let i: number = 0; i < input.length; i++) {
    let code: number = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xC0 | (code >> 6));
      bytes.push(0x80 | (code & 0x3F));
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < input.length) {
      const next: number = input.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        const cp: number = ((code - 0xD800) << 10) + (next - 0xDC00) + 0x10000;
        bytes.push(0xF0 | (cp >> 18));
        bytes.push(0x80 | ((cp >> 12) & 0x3F));
        bytes.push(0x80 | ((cp >> 6) & 0x3F));
        bytes.push(0x80 | (cp & 0x3F));
        i += 1;
      } else {
        bytes.push(0xEF, 0xBF, 0xBD);
      }
    } else {
      bytes.push(0xE0 | (code >> 12));
      bytes.push(0x80 | ((code >> 6) & 0x3F));
      bytes.push(0x80 | (code & 0x3F));
    }
  }
  const view: Uint8Array = new Uint8Array(bytes.length);
  for (let j: number = 0; j < bytes.length; j++) {
    view[j] = bytes[j];
  }
  return view.buffer;
}

class UiStatPair {
  index: number = 0;
  left: UiStatItem = new UiStatItem();
  right: UiStatItem | null = null;
}

@Component
struct ChatMessageItem {
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  msgKey: string = '';
  initialMsg: ChatMessage = new ChatMessage();
  getMessageByKey: (key: string) => ChatMessage | null = () => null;
  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenWorkbench: (path: string) => void = () => {};
  onPreviewImage: (signedUrl: string, title: string) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Consume('clarvy_chat_colors') colors: ThemeColors;
  @Consume('clarvy_msg_signal') @Watch('onMsgSignal') msgSignal: string;
  @Consume('clarvy_last_assistant_key') lastAssistantKey: string;
  @Consume('clarvy_chat_streaming') chatStreaming: boolean;

  @State itemMsg: ChatMessage = new ChatMessage();
  @State parsed: ParsedAssistant = new ParsedAssistant();
  @State effectiveOptionGroups: OptionGroup[] = [];
  @State signedMediaTick: number = 0;

  @State thinkingToggled: boolean = false;
  @State expandedToolKeys: string[] = [];
  @State copiedBlockKey: string = '';
  @State selectedOptionKeys: string[] = [];
  @State submittedOptionGroupKeys: string[] = [];
  @State permAnswerKeys: string[] = [];

  private copyResetTimer: number = -1;
  private lastRevision: number = -1;
  private lastRefId: string = '';
  private parsedUiCards: Map<number, ParsedUiCard> = new Map<number, ParsedUiCard>();
  private signedUrlMap: Map<string, string> = new Map<string, string>();
  private signingInFlight: Map<string, boolean> = new Map<string, boolean>();
  private isDisposed: boolean = false;

  aboutToAppear(): void {
    this.isDisposed = false;
    const latest: ChatMessage | null = this.getMessageByKey(this.msgKey);
    this.applyMessage(latest !== null ? latest : this.initialMsg);
  }

  aboutToDisappear(): void {
    this.isDisposed = true;
    if (this.copyResetTimer !== -1) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = -1;
    }
  }

  onMsgSignal(): void {
    const sep: number = this.msgSignal.indexOf('|');
    const targetKey: string = sep >= 0 ? this.msgSignal.substring(0, sep) : '';
    if (targetKey !== '*' && targetKey !== this.msgKey && targetKey !== this.itemMsg.id) {
      return;
    }
    const fresh: ChatMessage | null = this.getMessageByKey(this.msgKey);
    if (fresh === null) {
      return;
    }
    if (
      fresh.revision === this.lastRevision &&
      fresh.id === this.lastRefId &&
      fresh.text === this.itemMsg.text &&
      fresh.status === this.itemMsg.status &&
      fresh.streaming === this.itemMsg.streaming
    ) {
      return;
    }
    this.applyMessage(fresh);
  }

  private applyMessage(fresh: ChatMessage): void {
    this.lastRevision = fresh.revision;
    this.lastRefId = fresh.id;

    if (fresh.role !== 'user' && fresh.role !== 'system' && fresh.role !== 'permission') {
      const nextParsed: ParsedAssistant = getCachedParsedAssistant(fresh);
      this.parsed = nextParsed;
      this.parsedUiCards.clear();
      for (let i: number = 0; i < nextParsed.blocks.length; i++) {
        const blk: MarkdownBlock = nextParsed.blocks[i];
        const langLower: string = blk.language.toLowerCase();
        if (
          blk.type === 'ui_card' ||
          blk.type === 'openui' ||
          (blk.type === 'code' && (langLower === 'ui' || langLower === 'openui'))
        ) {
          this.parsedUiCards.set(i, parseUiCardBlock(blk));
        }
      }
      this.effectiveOptionGroups = fresh.optionGroups.length > 0 ? fresh.optionGroups : nextParsed.optionGroups;
    } else {
      this.parsedUiCards.clear();
      this.effectiveOptionGroups = [];
    }

    if (fresh === this.itemMsg) {
      this.itemMsg = fresh.clone();
    } else {
      this.itemMsg = fresh;
    }

    this.ensureMediaSigned(this.itemMsg.media);
  }

  private ensureMediaSigned(media: MediaAttachment[]): void {
    for (let i: number = 0; i < media.length; i++) {
      const att: MediaAttachment = media[i];
      if (!isImageAttachment(att)) {
        continue;
      }
      const rawUrl: string = att.url.trim();
      if (rawUrl.length === 0) {
        continue;
      }
      if (this.signedUrlMap.has(rawUrl) || this.signingInFlight.has(rawUrl)) {
        continue;
      }
      this.signingInFlight.set(rawUrl, true);
      this.api.signMediaUrl(rawUrl).then((res: ApiResult<string>) => {
        this.signingInFlight.delete(rawUrl);
        if (this.isDisposed) {
          return;
        }
        if (res.ok && res.data !== null && res.data.length > 0) {
          this.signedUrlMap.set(rawUrl, res.data);
          this.signedMediaTick += 1;
        } else if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          this.signedUrlMap.set(rawUrl, rawUrl);
          this.signedMediaTick += 1;
        }
      }).catch(() => {
        this.signingInFlight.delete(rawUrl);
        if (this.isDisposed) {
          return;
        }
        if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          this.signedUrlMap.set(rawUrl, rawUrl);
          this.signedMediaTick += 1;
        }
      });
    }
  }

  private getSignedImageUrl(rawUrl: string): string {
    if (this.signedMediaTick < 0) {
      return '';
    }
    const trimmed: string = rawUrl.trim();
    const signed: string | undefined = this.signedUrlMap.get(trimmed);
    return signed !== undefined ? signed : '';
  }

  private isLastAssistantMessage(): boolean {
    return this.lastAssistantKey.length > 0 && this.lastAssistantKey === this.msgKey;
  }

  private getInlineSpans(rawText: string): InlineSpan[] {
    return parseInlineSpans(rawText);
  }

  private handleInlineLinkClick(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    triggerLightTap();
    if (trimmed.startsWith('/')) {
      this.onOpenWorkbench(trimmed);
      return;
    }
    const lower: string = trimmed.toLowerCase();
    if (!lower.startsWith('http://') && !lower.startsWith('https://') && !lower.startsWith('mailto:')) {
      promptAction.showToast({ message: '不支持打开此类型链接', duration: 1600 });
      return;
    }
    const baseUrl: string = this.api.getBaseUrl().trim();
    if (baseUrl.length > 0 && trimmed.startsWith(baseUrl)) {
      const rel: string = trimmed.substring(baseUrl.length);
      this.onOpenWorkbench(rel.length > 0 && rel.startsWith('/') ? rel : '/');
      return;
    }
    const cancelBtn: promptAction.Button = { text: '取消', color: this.colors.muted };
    const openBtn: promptAction.Button = { text: '在浏览器打开', color: this.colors.accent };
    const opts: promptAction.ShowDialogOptions = {
      title: '打开外部链接',
      message: trimmed,
      buttons: [cancelBtn, openBtn]
    };
    promptAction.showDialog(opts).then((res: promptAction.ShowDialogSuccessResponse) => {
      if (res.index === 1) {
        this.openExternalUrl(trimmed);
      }
    }).catch(() => {});
  }

  private openExternalUrl(url: string): void {
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: url
      };
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      ctx.startAbility(want).catch(() => {
        promptAction.showToast({ message: '无法唤起系统浏览器', duration: 1600 });
      });
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法唤起系统浏览器', duration: 1600 });
      }
    }
  }

  private getBlockListMarker(blockIdx: number, liIdx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b !== null && b.ordered) {
      const startNum: number = b.startNumber > 0 ? b.startNumber : 1;
      return (startNum + liIdx).toString() + '.';
    }
    return '•';
  }

  private getBlockTableHeaders(blockIdx: number): string[] {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    return b !== null ? b.tableHeaders : [];
  }

  private getBlockTableRows(blockIdx: number): string[][] {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    return b !== null ? b.tableRows : [];
  }

  private getUiCard(blockIdx: number): ParsedUiCard {
    const existing: ParsedUiCard | undefined = this.parsedUiCards.get(blockIdx);
    if (existing !== undefined) {
      return existing;
    }
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b !== null) {
      const parsedCard: ParsedUiCard = parseUiCardBlock(b);
      this.parsedUiCards.set(blockIdx, parsedCard);
      return parsedCard;
    }
    return new ParsedUiCard();
  }

  private isBlockUiCard(blockIdx: number): boolean {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b === null) {
      return false;
    }
    if (b.type === 'ui_card' || b.type === 'openui') {
      return true;
    }
    if (b.type === 'code') {
      const langLower: string = b.language.toLowerCase();
      return langLower === 'ui' || langLower === 'openui';
    }
    return false;
  }

  private getUiCalloutAccent(tone: string): string {
    if (tone === 'success' || tone === 'ok' || tone === 'done') {
      return this.colors.success;
    }
    if (tone === 'warning' || tone === 'warn' || tone === 'caution') {
      return this.colors.warning;
    }
    if (tone === 'danger' || tone === 'error') {
      return this.colors.danger;
    }
    return this.colors.accent;
  }

  private getUiCalloutBg(tone: string): string {
    if (tone === 'success' || tone === 'ok' || tone === 'done') {
      return this.colors.successSoft;
    }
    if (tone === 'warning' || tone === 'warn' || tone === 'caution') {
      return this.colors.warningSoft;
    }
    if (tone === 'danger' || tone === 'error') {
      return this.colors.dangerSoft;
    }
    return this.colors.accentSoft;
  }

  private getUiStatPairs(blockIdx: number): UiStatPair[] {
    const card: ParsedUiCard = this.getUiCard(blockIdx);
    const pairs: UiStatPair[] = [];
    for (let i: number = 0; i < card.statItems.length; i += 2) {
      const p: UiStatPair = new UiStatPair();
      p.index = i;
      p.left = card.statItems[i];
      p.right = (i + 1 < card.statItems.length) ? card.statItems[i + 1] : null;
      pairs.push(p);
    }
    return pairs;
  }

  private getTableColWidth(headers: string[], rows: string[][], colIdx: number): number {
    let maxChars: number = 4;
    if (colIdx >= 0 && colIdx < headers.length) {
      const hLen: number = headers[colIdx].length;
      if (hLen > maxChars) {
        maxChars = hLen;
      }
    }
    const maxSampleRows: number = rows.length < 20 ? rows.length : 20;
    for (let r: number = 0; r < maxSampleRows; r++) {
      if (colIdx >= 0 && colIdx < rows[r].length) {
        const cLen: number = rows[r][colIdx].length;
        if (cLen > maxChars) {
          maxChars = cLen;
        }
      }
    }
    const est: number = maxChars * 12 + 24;
    if (est < 92) {
      return 92;
    }
    if (est > 210) {
      return 210;
    }
    return est;
  }

  private getTableRowCell(row: string[], colIdx: number): string {
    if (colIdx < 0 || colIdx >= row.length) {
      return '';
    }
    return row[colIdx];
  }

  private getStepStatusBadge(status: string): string {
    if (status === 'done' || status === 'completed' || status === 'success') {
      return '✓';
    }
    if (status === 'running' || status === 'active' || status === 'in_progress') {
      return '●';
    }
    return '';
  }

  private getStepCircleBg(status: string): string {
    if (status === 'done' || status === 'completed' || status === 'success') {
      return this.colors.successSoft;
    }
    if (status === 'running' || status === 'active' || status === 'in_progress') {
      return this.colors.accentSoft;
    }
    return this.colors.bg;
  }

  private getStepCircleFg(status: string): string {
    if (status === 'done' || status === 'completed' || status === 'success') {
      return this.colors.success;
    }
    if (status === 'running' || status === 'active' || status === 'in_progress') {
      return this.colors.accent;
    }
    return this.colors.faint;
  }

  private getBlock(idx: number): MarkdownBlock | null {
    if (idx < 0 || idx >= this.parsed.blocks.length) {
      return null;
    }
    return this.parsed.blocks[idx];
  }

  private getBlockType(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.type : 'paragraph';
  }

  private getBlockLevel(idx: number): number {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.level : 1;
  }

  private getBlockText(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.text : '';
  }

  private getBlockLanguage(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null || b.language.length === 0) {
      return '代码';
    }
    return b.language;
  }

  private getBlockItems(idx: number): string[] {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.items : [];
  }

  private getBlockListItem(blockIdx: number, liIdx: number): string {
    const b: MarkdownBlock | null = this.getBlock(blockIdx);
    if (b === null || liIdx < 0 || liIdx >= b.items.length) {
      return '';
    }
    return b.items[liIdx];
  }

  private isThinkingExpanded(): boolean {
    const defaultOpen: boolean = this.itemMsg.streaming && this.itemMsg.text.trim().length === 0;
    return this.thinkingToggled ? !defaultOpen : defaultOpen;
  }

  private toggleThinking(): void {
    triggerLightTap();
    this.thinkingToggled = !this.thinkingToggled;
  }

  private getThinkingHeaderTitle(): string {
    if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
      return '正在思考...';
    }
    if (this.itemMsg.thinkingDurationMs > 0) {
      const sec: string = (this.itemMsg.thinkingDurationMs / 1000).toFixed(1);
      return '思考过程（' + sec + ' 秒）';
    }
    return '思考过程';
  }

  private getTool(idx: number): ToolItem | null {
    if (idx < 0 || idx >= this.itemMsg.tools.length) {
      return null;
    }
    return this.itemMsg.tools[idx];
  }

  private getToolKey(tool: ToolItem, idx: number): string {
    const bid: string = tool.blockId.length > 0 ? tool.blockId : idx.toString();
    return this.msgKey + '_tool_' + bid;
  }

  private getToolKeyByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return this.msgKey + '_tool_' + idx.toString();
    }
    return this.getToolKey(t, idx);
  }

  private isToolRunningByIdx(idx: number): boolean {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null && t.running;
  }

  private isToolErrorByIdx(idx: number): boolean {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null && t.isError;
  }

  private getToolSummaryByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '辅助处理';
    }
    if (t.summary.trim().length > 0) {
      return t.summary.trim();
    }
    return humanizeToolName(t.toolName);
  }

  private getToolStatusByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    return humanizeToolStatus(t.running, t.isError);
  }

  private getToolInputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    return t !== null ? t.inputPreview.trim() : '';
  }

  private getToolFullOutputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    return t.output.length > 0 ? t.output : t.preview;
  }

  private getToolTruncatedOutputByIdx(idx: number): string {
    const t: ToolItem | null = this.getTool(idx);
    if (t === null) {
      return '';
    }
    const src: string = t.output.trim().length > 0 ? t.output.trim() : t.preview.trim();
    if (src.length === 0) {
      return '';
    }
    const lines: string[] = src.split('\n');
    const maxLines: number = 8;
    if (lines.length <= maxLines && src.length <= 600) {
      return src;
    }
    const sliced: string[] = [];
    const limit: number = lines.length < maxLines ? lines.length : maxLines;
    for (let i: number = 0; i < limit; i++) {
      sliced.push(lines[i]);
    }
    let joined: string = sliced.join('\n');
    if (joined.length > 600) {
      joined = joined.substring(0, 600);
    }
    return joined + '\n… 内容较长，可点击右上角复制查看完整内容';
  }

  private isToolExpanded(key: string): boolean {
    for (let i: number = 0; i < this.expandedToolKeys.length; i++) {
      if (this.expandedToolKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private toggleTool(key: string): void {
    triggerLightTap();
    const next: string[] = [];
    let found: boolean = false;
    for (let i: number = 0; i < this.expandedToolKeys.length; i++) {
      if (this.expandedToolKeys[i] === key) {
        found = true;
      } else {
        next.push(this.expandedToolKeys[i]);
      }
    }
    if (!found) {
      next.push(key);
    }
    this.expandedToolKeys = next;
  }

  private copyTextToPasteboard(blockKey: string, text: string): void {
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      this.copiedBlockKey = blockKey;
      if (this.copyResetTimer !== -1) {
        clearTimeout(this.copyResetTimer);
      }
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = -1;
        this.copiedBlockKey = '';
      }, 1500);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      const tip: string = e.message !== undefined && e.message.length > 0 ? '复制失败' : '复制失败';
      promptAction.showToast({ message: tip, duration: 1500 });
    }
  }

  private getFriendlyErrorBody(): string {
    return humanizeError(0, this.itemMsg.errorCode, this.itemMsg.errorMessage);
  }

  private getOptionGroupKey(groupIndex: number): string {
    return this.msgKey + '_og_' + groupIndex.toString();
  }

  private getOptionChoiceKey(groupKey: string, label: string): string {
    return groupKey + '::' + label;
  }

  private isOptionGroupSubmitted(groupKey: string): boolean {
    for (let i: number = 0; i < this.submittedOptionGroupKeys.length; i++) {
      if (this.submittedOptionGroupKeys[i] === groupKey) {
        return true;
      }
    }
    return false;
  }

  private isOptionSelected(groupKey: string, label: string): boolean {
    const target: string = this.getOptionChoiceKey(groupKey, label);
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      if (this.selectedOptionKeys[i] === target) {
        return true;
      }
    }
    return false;
  }

  private getSelectedLabelsForGroup(groupKey: string): string[] {
    const prefix: string = groupKey + '::';
    const result: string[] = [];
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const item: string = this.selectedOptionKeys[i];
      if (item.indexOf(prefix) === 0) {
        result.push(item.substring(prefix.length));
      }
    }
    return result;
  }

  private toggleOptionChoice(groupKey: string, multi: boolean, label: string): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    triggerLightTap();
    const target: string = this.getOptionChoiceKey(groupKey, label);
    const prefix: string = groupKey + '::';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.selectedOptionKeys.length; i++) {
      const cur: string = this.selectedOptionKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Replace single choice
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.selectedOptionKeys = next;
  }

  private submitOptionGroup(groupKey: string, group: OptionGroup): void {
    if (this.isOptionGroupSubmitted(groupKey)) {
      return;
    }
    const labels: string[] = this.getSelectedLabelsForGroup(groupKey);
    if (labels.length === 0) {
      return;
    }
    triggerConfirmTap();
    const nextSubmitted: string[] = this.submittedOptionGroupKeys.slice();
    nextSubmitted.push(groupKey);
    this.submittedOptionGroupKeys = nextSubmitted;
    const answerText: string = group.question.trim().length > 0
      ? group.question.trim() + '：' + labels.join('、')
      : labels.join('、');
    this.onSendMessage(answerText, []);
  }

  private getPermAnswerEntryKey(requestId: string, question: string, label: string): string {
    return requestId + '||' + question + '||' + label;
  }

  private isPermAnswerSelected(requestId: string, question: string, label: string): boolean {
    const key: string = this.getPermAnswerEntryKey(requestId, question, label);
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      if (this.permAnswerKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private togglePermAnswer(requestId: string, question: string, multi: boolean, label: string): void {
    triggerLightTap();
    const target: string = this.getPermAnswerEntryKey(requestId, question, label);
    const prefix: string = requestId + '||' + question + '||';
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
      const cur: string = this.permAnswerKeys[i];
      if (cur === target) {
        existed = true;
        if (!multi) {
          next.push(cur);
        }
      } else if (!multi && cur.indexOf(prefix) === 0) {
        // Single choice replace
      } else {
        next.push(cur);
      }
    }
    if (!existed) {
      next.push(target);
    }
    this.permAnswerKeys = next;
  }

  private buildPermAnswerMap(perm: PermissionRequestItem): Map<string, string> {
    const map: Map<string, string> = new Map<string, string>();
    for (let qIdx: number = 0; qIdx < perm.questions.length; qIdx++) {
      const q: OptionGroup = perm.questions[qIdx];
      const prefix: string = perm.requestId + '||' + q.question + '||';
      const chosen: string[] = [];
      for (let i: number = 0; i < this.permAnswerKeys.length; i++) {
        const entry: string = this.permAnswerKeys[i];
        if (entry.indexOf(prefix) === 0) {
          chosen.push(entry.substring(prefix.length));
        }
      }
      if (chosen.length > 0) {
        map.set(q.question, chosen.join(', '));
      }
    }
    return map;
  }

  @Builder
  MediaAttachmentsBuilder(alignEnd: boolean) {
    Scroll() {
      Row({ space: 8 }) {
        ForEach(this.itemMsg.media, (att: MediaAttachment, idx: number) => {
          if (isImageAttachment(att)) {
            Stack({ alignContent: Alignment.Center }) {
              if (this.getSignedImageUrl(att.url).length > 0) {
                Image(this.getSignedImageUrl(att.url))
                  .width(144)
                  .height(144)
                  .objectFit(ImageFit.Cover)
                  .borderRadius(12)
                  .onClick(() => {
                    triggerLightTap();
                    this.onPreviewImage(this.getSignedImageUrl(att.url), att.filename);
                  })
              } else {
                Column({ space: 6 }) {
                  LoadingProgress()
                    .width(20)
                    .height(20)
                    .color(this.colors.accent)
                  Text(att.filename.length > 0 ? att.filename : '加载图片...')
                    .fontSize(11)
                    .fontColor(this.colors.faint)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .constraintSize({ maxWidth: 120 })
                }
                .width(144)
                .height(144)
                .justifyContent(FlexAlign.Center)
                .alignItems(HorizontalAlign.Center)
                .backgroundColor(this.colors.surface)
              }
            }
            .width(144)
            .height(144)
            .borderRadius(12)
            .border({ width: 1, color: this.colors.border })
            .clip(true)
          } else {
            Row({ space: 6 }) {
              Text('文')
                .fontSize(11)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.accent)
                .padding({ left: 5, right: 5, top: 2, bottom: 2 })
                .backgroundColor(this.colors.accentSoft)
                .borderRadius(5)
              Column({ space: 1 }) {
                Text(att.filename.length > 0 ? att.filename : '资料')
                  .fontSize(12.5)
                  .fontColor(this.colors.fg)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 160 })
                if (formatFileSize(att.size).length > 0) {
                  Text(formatFileSize(att.size))
                    .fontSize(10.5)
                    .fontColor(this.colors.faint)
                }
              }
              .alignItems(HorizontalAlign.Start)
            }
            .padding({ left: 8, right: 10, top: 6, bottom: 6 })
            .backgroundColor(this.colors.surface)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.border })
          }
        }, (att: MediaAttachment, idx: number) => this.msgKey + '_att_' + idx.toString() + '_' + att.url + '_' + att.filename + '_' + this.signedMediaTick.toString())
      }
      .justifyContent(alignEnd ? FlexAlign.End : FlexAlign.Start)
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .width('100%')
    .align(alignEnd ? Alignment.End : Alignment.Start)
  }

  @Builder
  RichInlineTextBuilder(rawText: string, fontSize: number, fontColor: string, lineHeight: number, baseBold: boolean) {
    Text() {
      ForEach(this.getInlineSpans(rawText), (sp: InlineSpan, spIdx: number) => {
        if (sp.linkUrl.length > 0) {
          Span(sp.text)
            .fontColor(this.colors.accent)
            .fontWeight(sp.bold || baseBold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(sp.italic ? FontStyle.Italic : FontStyle.Normal)
            .decoration({
              type: sp.strike ? TextDecorationType.LineThrough : TextDecorationType.Underline,
              color: this.colors.accent
            })
            .onClick(() => {
              this.handleInlineLinkClick(sp.linkUrl);
            })
        } else if (sp.code) {
          Span(' ' + sp.text + ' ')
            .fontFamily('monospace')
            .fontSize(fontSize > 2 ? fontSize - 1.5 : fontSize)
            .fontColor(this.colors.accentStrong)
            .textBackgroundStyle({ color: this.colors.code, radius: 4 })
        } else {
          Span(sp.text)
            .fontColor(fontColor)
            .fontWeight(sp.bold || baseBold ? FontWeight.Bold : FontWeight.Normal)
            .fontStyle(sp.italic ? FontStyle.Italic : FontStyle.Normal)
            .decoration({
              type: sp.strike ? TextDecorationType.LineThrough : TextDecorationType.None,
              color: fontColor
            })
        }
      }, (sp: InlineSpan, spIdx: number) => spIdx.toString() + '_' + sp.text + '_' + (sp.bold ? 'b' : '') + (sp.italic ? 'i' : '') + (sp.code ? 'c' : '') + (sp.strike ? 's' : '') + sp.linkUrl)
    }
    .fontSize(fontSize)
    .fontColor(fontColor)
    .lineHeight(lineHeight)
    .width('100%')
    .copyOption(CopyOptions.LocalDevice)
  }

  @Builder
  MarkdownTableBuilder(headers: string[], rows: string[][], keyPrefix: string) {
    Scroll() {
      Column({ space: 0 }) {
        if (headers.length > 0) {
          Row({ space: 0 }) {
            ForEach(headers, (hText: string, colIdx: number) => {
              Column() {
                this.RichInlineTextBuilder(hText, 13, this.colors.fg, 19, true)
              }
              .width(this.getTableColWidth(headers, rows, colIdx))
              .padding({ left: 10, right: 10, top: 8, bottom: 8 })
              .border({
                width: { right: colIdx < headers.length - 1 ? 0.5 : 0 },
                color: this.colors.border
              })
              .alignItems(HorizontalAlign.Start)
            }, (hText: string, colIdx: number) => keyPrefix + '_th_' + colIdx.toString() + '_' + hText)
          }
          .backgroundColor(this.colors.surface)
          .border({ width: { bottom: 1 }, color: this.colors.borderStrong })
          .alignItems(VerticalAlign.Top)
        }

        ForEach(rows, (row: string[], rowIdx: number) => {
          Row({ space: 0 }) {
            ForEach(headers.length > 0 ? headers : row, (_cellMarker: string, colIdx: number) => {
              Column() {
                this.RichInlineTextBuilder(this.getTableRowCell(row, colIdx), 13, this.colors.fg, 19, false)
              }
              .width(this.getTableColWidth(headers, rows, colIdx))
              .padding({ left: 10, right: 10, top: 7, bottom: 7 })
              .border({
                width: { right: colIdx < (headers.length > 0 ? headers.length : row.length) - 1 ? 0.5 : 0 },
                color: this.colors.border
              })
              .alignItems(HorizontalAlign.Start)
            }, (_cellMarker: string, colIdx: number) => keyPrefix + '_td_' + rowIdx.toString() + '_' + colIdx.toString() + '_' + this.getTableRowCell(row, colIdx))
          }
          .backgroundColor(rowIdx % 2 === 1 ? this.colors.surface : this.colors.bg)
          .border({
            width: { bottom: rowIdx < rows.length - 1 ? 0.5 : 0 },
            color: this.colors.border
          })
          .alignItems(VerticalAlign.Top)
        }, (row: string[], rowIdx: number) => keyPrefix + '_tr_' + rowIdx.toString() + '_' + row.join('|'))
      }
      .borderRadius(10)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    }
    .width('100%')
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
  }

  @Builder
  UiCardBlockBuilder(blockIdx: number) {
    if (this.getUiCard(blockIdx).kind === 'streaming_placeholder') {
      Row({ space: 8 }) {
        LoadingProgress()
          .width(15)
          .height(15)
          .color(this.colors.accent)
        Text('正在生成交互视图…')
          .fontSize(13)
          .fontColor(this.colors.muted)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 11, bottom: 11 })
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
    } else if (this.getUiCard(blockIdx).kind === 'callout') {
      Column() {
        Column({ space: 5 }) {
          if (this.getUiCard(blockIdx).title.length > 0) {
            Text(this.getUiCard(blockIdx).title)
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.getUiCalloutAccent(this.getUiCard(blockIdx).tone))
              .width('100%')
          }
          if (this.getUiCard(blockIdx).body.length > 0) {
            this.RichInlineTextBuilder(this.getUiCard(blockIdx).body, 13.5, this.colors.fg, 21, false)
          }
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 10, bottom: 10 })
        .border({ width: { left: 3.5 }, color: this.getUiCalloutAccent(this.getUiCard(blockIdx).tone) })
      }
      .width('100%')
      .backgroundColor(this.getUiCalloutBg(this.getUiCard(blockIdx).tone))
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    } else if (this.getUiCard(blockIdx).kind === 'kv') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 0 }) {
          ForEach(this.getUiCard(blockIdx).kvItems, (kv: UiKvItem, kvIdx: number) => {
            Row({ space: 10 }) {
              Text(kv.label)
                .fontSize(12.5)
                .fontColor(this.colors.faint)
                .width(104)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
              Text(kv.value)
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .layoutWeight(1)
                .lineHeight(20)
                .copyOption(CopyOptions.LocalDevice)
            }
            .width('100%')
            .padding({ top: 7, bottom: 7 })
            .border({
              width: { bottom: kvIdx < this.getUiCard(blockIdx).kvItems.length - 1 ? 0.5 : 0 },
              color: this.colors.border
            })
            .alignItems(VerticalAlign.Top)
          }, (kv: UiKvItem, kvIdx: number) => this.msgKey + '_kv_' + blockIdx.toString() + '_' + kvIdx.toString() + '_' + kv.label)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'stats') {
      Column({ space: 10 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 8 }) {
          ForEach(this.getUiStatPairs(blockIdx), (pair: UiStatPair) => {
            Row({ space: 8 }) {
              Column({ space: 4 }) {
                Text(pair.left.label)
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                Text(pair.left.value)
                  .fontSize(18)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.colors.fg)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                if (pair.left.delta.length > 0) {
                  Text(pair.left.delta)
                    .fontSize(11)
                    .fontColor(this.colors.accent)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                }
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
              .padding(11)
              .backgroundColor(this.colors.bg)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.border })

              if (pair.right !== null) {
                Column({ space: 4 }) {
                  Text(pair.right.label)
                    .fontSize(11.5)
                    .fontColor(this.colors.faint)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  Text(pair.right.value)
                    .fontSize(18)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.colors.fg)
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                  if (pair.right.delta.length > 0) {
                    Text(pair.right.delta)
                      .fontSize(11)
                      .fontColor(this.colors.accent)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)
                .padding(11)
                .backgroundColor(this.colors.bg)
                .borderRadius(10)
                .border({ width: 1, color: this.colors.border })
              }
            }
            .width('100%')
          }, (pair: UiStatPair) => this.msgKey + '_stp_' + blockIdx.toString() + '_' + pair.index.toString() + '_' + pair.left.value)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'steps') {
      Column({ space: 10 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        Column({ space: 10 }) {
          ForEach(this.getUiCard(blockIdx).stepItems, (st: UiStepItem, stIdx: number) => {
            Row({ space: 10 }) {
              Stack({ alignContent: Alignment.Center }) {
                Circle()
                  .width(22)
                  .height(22)
                  .fill(this.getStepCircleBg(st.status))
                  .stroke(this.colors.border)
                  .strokeWidth(1)
                Text(this.getStepStatusBadge(st.status).length > 0
                  ? this.getStepStatusBadge(st.status)
                  : (stIdx + 1).toString())
                  .fontSize(11)
                  .fontWeight(FontWeight.Bold)
                  .fontColor(this.getStepCircleFg(st.status))
              }
              .width(22)
              .height(22)
              .margin({ top: 1 })

              Column({ space: 2 }) {
                Text(st.title)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
                  .width('100%')
                if (st.desc.length > 0) {
                  Text(st.desc)
                    .fontSize(12.5)
                    .fontColor(this.colors.muted)
                    .lineHeight(18)
                    .width('100%')
                }
              }
              .layoutWeight(1)
              .alignItems(HorizontalAlign.Start)
            }
            .width('100%')
            .alignItems(VerticalAlign.Top)
          }, (st: UiStepItem, stIdx: number) => this.msgKey + '_step_' + blockIdx.toString() + '_' + stIdx.toString() + '_' + st.title)
        }
        .width('100%')
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'cards') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        ForEach(this.getUiCard(blockIdx).cardItems, (sc: UiSubCardItem, scIdx: number) => {
          Column({ space: 4 }) {
            Row({ space: 8 }) {
              Text(sc.title)
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .layoutWeight(1)
              if (sc.badge.length > 0) {
                Text(sc.badge)
                  .fontSize(11)
                  .fontColor(this.colors.accent)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .backgroundColor(this.colors.accentSoft)
                  .borderRadius(4)
              }
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)

            if (sc.desc.length > 0) {
              Text(sc.desc)
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
            }
          }
          .width('100%')
          .padding(11)
          .backgroundColor(this.colors.bg)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.border })
          .alignItems(HorizontalAlign.Start)
        }, (sc: UiSubCardItem, scIdx: number) => this.msgKey + '_sc_' + blockIdx.toString() + '_' + scIdx.toString() + '_' + sc.title)
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    } else if (this.getUiCard(blockIdx).kind === 'table') {
      Column({ space: 8 }) {
        if (this.getUiCard(blockIdx).title.length > 0) {
          Text(this.getUiCard(blockIdx).title)
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
            .width('100%')
        }
        this.MarkdownTableBuilder(
          this.getUiCard(blockIdx).tableHeaders,
          this.getUiCard(blockIdx).tableRows,
          this.msgKey + '_uitbl_' + blockIdx.toString()
        )
      }
      .width('100%')
    } else {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text('⊞')
            .fontSize(16)
            .fontColor(this.colors.accent)
          Column({ space: 2 }) {
            Text(this.getUiCard(blockIdx).title.length > 0 ? this.getUiCard(blockIdx).title : '交互视图')
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.colors.fg)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.getUiCard(blockIdx).subtitle.length > 0) {
              Text(this.getUiCard(blockIdx).subtitle)
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(17)
                .maxLines(2)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
            }
          }
          .layoutWeight(1)
          .alignItems(HorizontalAlign.Start)
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        Text('在工作台查看')
          .width('100%')
          .height(38)
          .textAlign(TextAlign.Center)
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.accent)
          .backgroundColor(this.colors.accentSoft)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.onOpenWorkbench(this.getUiCard(blockIdx).workbenchPath);
          })
      }
      .width('100%')
      .padding(13)
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
    }
  }

  @Builder
  UserMessageBuilder() {
    Column({ space: 6 }) {
      if (this.itemMsg.media.length > 0) {
        this.MediaAttachmentsBuilder(true)
      }

      if (this.itemMsg.text.trim().length > 0) {
        Column() {
          Text(this.itemMsg.text)
            .fontSize(15)
            .fontColor(this.colors.fg)
            .lineHeight(24)
            .copyOption(CopyOptions.LocalDevice)
        }
        .constraintSize({ maxWidth: '82%' })
        .padding({ left: 14, right: 14, top: 10, bottom: 10 })
        .backgroundColor(this.colors.bubble)
        .borderRadius({ topLeft: 16, topRight: 16, bottomLeft: 16, bottomRight: 4 })
        .border({ width: 1, color: this.colors.border })
        .shadow({
          radius: 8,
          color: this.colors.shadowSoft,
          offsetX: 0,
          offsetY: 1
        })
      }

      if (this.itemMsg.status === 'sending') {
        Text('发送中...')
          .fontSize(11)
          .fontColor(this.colors.faint)
          .padding({ right: 4 })
      } else if (this.itemMsg.status === 'error') {
        Text('发送失败 · 重试')
          .fontSize(11.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.danger)
          .padding({ left: 9, right: 9, top: 4, bottom: 4 })
          .backgroundColor(this.colors.dangerSoft)
          .borderRadius(999)
          .border({ width: 0.5, color: this.colors.danger })
          .onClick(() => {
            if (!this.chatStreaming) {
              triggerConfirmTap();
              this.onRetryUserMessage(this.itemMsg);
            }
          })
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.End)
    .padding({ left: 16, right: 16 })
  }

  @Builder
  ThinkingDisclosureBuilder() {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else {
          Text('◈')
            .fontSize(12)
            .fontColor(this.colors.muted)
        }

        Text(this.getThinkingHeaderTitle())
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .fontFamily('HarmonyOS Sans SC')
          .layoutWeight(1)

        Text(this.isThinkingExpanded() ? '▾' : '▸')
          .fontSize(12)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.toggleThinking();
      })

      if (this.isThinkingExpanded()) {
        Column() {
          Text(this.itemMsg.thinkingText)
            .fontSize(13)
            .fontColor(this.colors.muted)
            .fontFamily('HarmonyOS Sans SC')
            .lineHeight(20)
            .width('100%')
        }
        .width('100%')
        .padding({ left: 10, top: 2, bottom: 2 })
        .border({ width: { left: 2 }, color: this.colors.borderStrong })
      }
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 10, bottom: 10 })
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  ToolCallPillByIndexBuilder(idx: number) {
    // Platform Iron Rule: tool failures strictly stay neutral gray, never red danger cards.
    Column({ space: 0 }) {
      Row({ space: 8 }) {
        if (this.isToolRunningByIdx(idx)) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else if (this.isToolErrorByIdx(idx)) {
          Text('ⓘ')
            .fontSize(12.5)
            .fontColor(this.colors.muted)
        } else {
          Text('✓')
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.muted)
        }

        Text(this.getToolSummaryByIdx(idx))
          .fontSize(12.5)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        if (this.getToolStatusByIdx(idx).length > 0) {
          Text(this.getToolStatusByIdx(idx))
            .fontSize(11.5)
            .fontColor(this.colors.faint)
        }

        Text(this.isToolExpanded(this.getToolKeyByIdx(idx)) ? '▾' : '▸')
          .fontSize(11)
          .fontColor(this.colors.faint)
      }
      .width('100%')
      .constraintSize({ minHeight: 38 })
      .padding({ left: 11, right: 11, top: 6, bottom: 6 })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.toggleTool(this.getToolKeyByIdx(idx));
      })

      if (this.isToolExpanded(this.getToolKeyByIdx(idx))) {
        Column({ space: 8 }) {
          if (this.getToolInputByIdx(idx).length > 0) {
            Column({ space: 4 }) {
              Text('操作内容')
                .fontSize(11.5)
                .fontColor(this.colors.faint)
              Text(this.getToolInputByIdx(idx))
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
                .padding(8)
                .backgroundColor(this.colors.code)
                .borderRadius(6)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }

          if (this.getToolTruncatedOutputByIdx(idx).length > 0) {
            Column({ space: 4 }) {
              Row() {
                Text(this.isToolErrorByIdx(idx) ? '执行反馈' : '执行结果')
                  .fontSize(11.5)
                  .fontColor(this.colors.faint)
                Blank()
                Text(this.copiedBlockKey === this.getToolKeyByIdx(idx) ? '已复制 ✓' : '复制')
                  .fontSize(11.5)
                  .fontColor(this.copiedBlockKey === this.getToolKeyByIdx(idx)
                    ? this.colors.success
                    : this.colors.muted)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                  .onClick(() => {
                    this.copyTextToPasteboard(
                      this.getToolKeyByIdx(idx),
                      this.getToolFullOutputByIdx(idx)
                    );
                  })
              }
              .width('100%')

              Text(this.getToolTruncatedOutputByIdx(idx))
                .fontSize(12)
                .fontColor(this.colors.muted)
                .lineHeight(18)
                .width('100%')
                .padding(8)
                .backgroundColor(this.colors.code)
                .borderRadius(6)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)
          }
        }
        .width('100%')
        .padding({ left: 11, right: 11, top: 4, bottom: 10 })
        .border({ width: { top: 0.5 }, color: this.colors.border })
      }
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(10)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  MarkdownBlockByIndexBuilder(blockIdx: number) {
    if (this.isBlockUiCard(blockIdx)) {
      this.UiCardBlockBuilder(blockIdx)
    } else if (this.getBlockType(blockIdx) === 'hr') {
      Divider()
        .strokeWidth(1)
        .color(this.colors.border)
        .margin({ top: 6, bottom: 6 })
        .width('100%')
    } else if (this.getBlockType(blockIdx) === 'table') {
      this.MarkdownTableBuilder(
        this.getBlockTableHeaders(blockIdx),
        this.getBlockTableRows(blockIdx),
        this.msgKey + '_tbl_' + blockIdx.toString()
      )
    } else if (this.getBlockType(blockIdx) === 'heading') {
      if (this.getBlockLevel(blockIdx) <= 1) {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 20, this.colors.fg, 27, true)
        }
        .width('100%')
        .margin({ top: 6, bottom: 2 })
      } else if (this.getBlockLevel(blockIdx) === 2) {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 18, this.colors.fg, 25, true)
        }
        .width('100%')
        .padding({ bottom: 6 })
        .margin({ top: 6, bottom: 2 })
        .border({ width: { bottom: 1 }, color: this.colors.border })
      } else {
        Column() {
          this.RichInlineTextBuilder(this.getBlockText(blockIdx), 16, this.colors.fg, 23, true)
        }
        .width('100%')
        .margin({ top: 4, bottom: 2 })
      }
    } else if (this.getBlockType(blockIdx) === 'quote') {
      Column() {
        this.RichInlineTextBuilder(this.getBlockText(blockIdx), 14.5, this.colors.muted, 23, false)
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .backgroundColor(this.colors.surface)
      .border({ width: { left: 3 }, color: this.colors.quoteBar })
      .borderRadius({ topLeft: 0, topRight: 8, bottomRight: 8, bottomLeft: 0 })
      .clip(true)
    } else if (this.getBlockType(blockIdx) === 'list') {
      Column({ space: 6 }) {
        ForEach(this.getBlockItems(blockIdx), (li: string, liIdx: number) => {
          Row({ space: 8 }) {
            Text(this.getBlockListMarker(blockIdx, liIdx))
              .fontSize(14.5)
              .fontColor(this.colors.faint)
              .lineHeight(25)
              .constraintSize({ minWidth: 16 })
            Column() {
              this.RichInlineTextBuilder(this.getBlockListItem(blockIdx, liIdx), 15, this.colors.fg, 25, false)
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .alignItems(VerticalAlign.Top)
          .padding({ left: 6 })
        }, (li: string, liIdx: number) => this.msgKey + '_li_' + blockIdx.toString() + '_' + liIdx.toString() + '_' + li)
      }
      .width('100%')
    } else if (this.getBlockType(blockIdx) === 'code') {
      Column({ space: 0 }) {
        Row() {
          Text(this.getBlockLanguage(blockIdx))
            .fontSize(11.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.faint)
          Blank()
          Text(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString() ? '已复制 ✓' : '复制')
            .fontSize(11.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
              ? this.colors.success
              : this.colors.muted)
            .padding({ left: 10, right: 10, top: 4, bottom: 4 })
            .borderRadius(6)
            .backgroundColor(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
              ? this.colors.successSoft
              : Color.Transparent)
            .onClick(() => {
              this.copyTextToPasteboard(this.msgKey + '_code_' + blockIdx.toString(), this.getBlockText(blockIdx));
            })
        }
        .width('100%')
        .height(34)
        .padding({ left: 12, right: 8 })
        .backgroundColor(this.colors.surface)
        .border({ width: { bottom: 0.5 }, color: this.colors.border })
        .alignItems(VerticalAlign.Center)

        Scroll() {
          Text(this.getBlockText(blockIdx))
            .fontSize(13)
            .fontFamily('monospace')
            .fontColor(this.colors.fg)
            .lineHeight(20)
            .padding(12)
            .copyOption(CopyOptions.LocalDevice)
        }
        .width('100%')
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .backgroundColor(this.colors.code)
      }
      .width('100%')
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .clip(true)
    } else {
      this.RichInlineTextBuilder(this.getBlockText(blockIdx), 15, this.colors.fg, 25, false)
    }
  }

  @Builder
  OptionGroupCardBuilder(group: OptionGroup, groupIdx: number) {
    Column({ space: 10 }) {
      Row({ space: 6 }) {
        Text(group.question.length > 0 ? group.question : '请选择一项')
          .fontSize(14)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
          .layoutWeight(1)
        if (group.multi) {
          Text('多选')
            .fontSize(11)
            .fontColor(this.colors.accent)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.accentSoft)
            .borderRadius(4)
        }
        if (this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
          Text('已提交')
            .fontSize(11)
            .fontColor(this.colors.success)
            .padding({ left: 6, right: 6, top: 2, bottom: 2 })
            .backgroundColor(this.colors.successSoft)
            .borderRadius(4)
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Column({ space: 8 }) {
        ForEach(group.options, (opt: OptionItem, optIdx: number) => {
          Row({ space: 10 }) {
            Text(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? (group.multi ? '☑' : '●')
              : (group.multi ? '☐' : '○'))
              .fontSize(15)
              .fontColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
                ? this.colors.accent
                : this.colors.faint)

            Column({ space: 2 }) {
              Text(opt.label)
                .fontSize(14)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
              if (opt.desc.length > 0) {
                Text(opt.desc)
                  .fontSize(12)
                  .fontColor(this.colors.faint)
                  .lineHeight(17)
              }
            }
            .layoutWeight(1)
            .alignItems(HorizontalAlign.Start)
          }
          .width('100%')
          .constraintSize({ minHeight: 44 })
          .padding({ left: 12, right: 12, top: 9, bottom: 9 })
          .borderRadius(8)
          .backgroundColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
            ? this.colors.accentSoft
            : this.colors.bg)
          .border({
            width: 1,
            color: this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? this.colors.accent
              : this.colors.border
          })
          .onClick(() => {
            this.toggleOptionChoice(this.getOptionGroupKey(groupIdx), group.multi, opt.label);
          })
        }, (opt: OptionItem, optIdx: number) => this.msgKey + '_o_' + groupIdx.toString() + '_' + optIdx.toString() + '_' + opt.label)
      }
      .width('100%')

      if (!this.isOptionGroupSubmitted(this.getOptionGroupKey(groupIdx))) {
        Row() {
          Blank()
          Text('提交选择')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primaryFg
              : this.colors.faint)
            .padding({ left: 16, right: 16, top: 8, bottom: 8 })
            .borderRadius(8)
            .backgroundColor(this.getSelectedLabelsForGroup(this.getOptionGroupKey(groupIdx)).length > 0
              ? this.colors.primary
              : this.colors.skeleton)
            .onClick(() => {
              this.submitOptionGroup(this.getOptionGroupKey(groupIdx), group);
            })
        }
        .width('100%')
      }
    }
    .width('100%')
    .padding(14)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
  }

  @Builder
  PermissionCardBuilder(perm: PermissionRequestItem) {
    Column() {
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Text(perm.isAskUserQuestion ? '需要你的回答' : '需要你的确认')
            .fontSize(14)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          if (perm.toolName.length > 0) {
            Text(humanizeToolName(perm.toolName))
              .fontSize(11.5)
              .fontFamily('HarmonyOS Sans SC')
              .fontColor(this.colors.warning)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(4)
              .backgroundColor(this.colors.warningSoft)
          }
          Blank()
          if (perm.settled) {
            Text(perm.behavior === 'allow' ? '已批准' : '已拒绝')
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(perm.behavior === 'allow' ? this.colors.success : this.colors.muted)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(4)
              .backgroundColor(perm.behavior === 'allow' ? this.colors.successSoft : this.colors.bg)
          }
        }
        .width('100%')
        .alignItems(VerticalAlign.Center)

        if (perm.isAskUserQuestion && perm.questions.length > 0) {
          Column({ space: 10 }) {
            ForEach(perm.questions, (q: OptionGroup, qIdx: number) => {
              Column({ space: 6 }) {
                Text(q.question)
                  .fontSize(13.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.fg)
                  .width('100%')

                ForEach(q.options, (opt: OptionItem, optIdx: number) => {
                  Row({ space: 8 }) {
                    Text(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? (q.multi ? '☑' : '●')
                      : (q.multi ? '☐' : '○'))
                      .fontSize(14)
                      .fontColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                        ? this.colors.accent
                        : this.colors.faint)
                    Column({ space: 2 }) {
                      Text(opt.label)
                        .fontSize(13.5)
                        .fontColor(this.colors.fg)
                      if (opt.desc.length > 0) {
                        Text(opt.desc)
                          .fontSize(11.5)
                          .fontColor(this.colors.faint)
                      }
                    }
                    .layoutWeight(1)
                    .alignItems(HorizontalAlign.Start)
                  }
                  .width('100%')
                  .constraintSize({ minHeight: 40 })
                  .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                  .borderRadius(8)
                  .backgroundColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                    ? this.colors.accentSoft
                    : this.colors.bg)
                  .border({
                    width: 1,
                    color: this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? this.colors.accent
                      : this.colors.border
                  })
                  .onClick(() => {
                    if (!perm.settled) {
                      this.togglePermAnswer(perm.requestId, q.question, q.multi, opt.label);
                    }
                  })
                }, (opt: OptionItem, optIdx: number) => perm.requestId + '_qo_' + qIdx.toString() + '_' + optIdx.toString())
              }
              .width('100%')
            }, (q: OptionGroup, qIdx: number) => perm.requestId + '_q_' + qIdx.toString())
          }
          .width('100%')
        } else if (perm.inputPreview.trim().length > 0) {
          Text(perm.inputPreview.trim())
            .fontSize(12.5)
            .fontColor(this.colors.muted)
            .lineHeight(19)
            .width('100%')
            .padding(10)
            .backgroundColor(this.colors.code)
            .borderRadius(8)
        }

        if (!perm.settled) {
          Row({ space: 10 }) {
            Text(perm.isAskUserQuestion ? '跳过' : '拒绝')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.fg)
              .backgroundColor(this.colors.surface)
              .borderRadius(10)
              .border({ width: 1, color: this.colors.borderStrong })
              .onClick(() => {
                triggerConfirmTap();
                this.onRespondPermission(perm.requestId, false, '用户拒绝', new Map<string, string>());
              })

            Text(perm.isAskUserQuestion ? '提交回答' : '批准执行')
              .layoutWeight(1)
              .height(40)
              .textAlign(TextAlign.Center)
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.primaryFg)
              .backgroundColor(this.colors.primary)
              .borderRadius(10)
              .onClick(() => {
                triggerConfirmTap();
                if (perm.isAskUserQuestion) {
                  this.onRespondPermission(perm.requestId, true, '', this.buildPermAnswerMap(perm));
                } else {
                  this.onRespondPermission(perm.requestId, true, '', new Map<string, string>());
                }
              })
          }
          .width('100%')
          .margin({ top: 2 })
        } else if (perm.settledReason.length > 0) {
          Text(perm.settledReason)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .width('100%')
        }
      }
      .width('100%')
      .padding(14)
      .border({ width: { left: 3.5 }, color: this.colors.warning })
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .clip(true)
  }

  @Builder
  AssistantContentBuilder() {
    Column({ space: 10 }) {
      if (this.itemMsg.thinkingText.trim().length > 0) {
        this.ThinkingDisclosureBuilder()
      }

      if (this.itemMsg.tools.length > 0) {
        Column({ space: 6 }) {
          ForEach(this.itemMsg.tools, (tool: ToolItem, idx: number) => {
            this.ToolCallPillByIndexBuilder(idx)
          }, (tool: ToolItem, idx: number) => this.getToolKey(tool, idx))
        }
        .width('100%')
      }

      if (this.itemMsg.media.length > 0) {
        this.MediaAttachmentsBuilder(false)
      }

      if (this.parsed.blocks.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.parsed.blocks, (block: MarkdownBlock, blockIdx: number) => {
            this.MarkdownBlockByIndexBuilder(blockIdx)
          }, (block: MarkdownBlock, blockIdx: number) => this.msgKey + '_b_' + blockIdx.toString() + '_' + block.type + '_' + block.uiType)
        }
        .width('100%')
      } else if (this.itemMsg.streaming && this.itemMsg.thinkingText.trim().length === 0 && this.itemMsg.tools.length === 0) {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
          Text('正在组织回复...')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .padding({ top: 4, bottom: 4 })
      }

      if (this.itemMsg.errorCode.length > 0 || this.itemMsg.errorMessage.length > 0) {
        Column({ space: 8 }) {
          Column({ space: 4 }) {
            Text(this.itemMsg.errorTitle.length > 0 ? this.itemMsg.errorTitle : '本次回复未能完成')
              .fontSize(13.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.colors.danger)
            if (this.getFriendlyErrorBody().length > 0) {
              Text(this.getFriendlyErrorBody())
                .fontSize(12.5)
                .fontColor(this.colors.danger)
                .lineHeight(18)
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)

          if (!this.chatStreaming) {
            Row() {
              Text('重试')
                .fontSize(12.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.danger)
                .padding({ left: 12, right: 12, top: 5, bottom: 5 })
                .backgroundColor(this.colors.surface)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.danger })
                .onClick(() => {
                  triggerConfirmTap();
                  this.onRegenerateMessage(this.itemMsg);
                })
            }
            .width('100%')
          }
        }
        .width('100%')
        .alignItems(HorizontalAlign.Start)
        .padding(12)
        .backgroundColor(this.colors.dangerSoft)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.danger })
      }

      if (this.effectiveOptionGroups.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.effectiveOptionGroups, (group: OptionGroup, gIdx: number) => {
            this.OptionGroupCardBuilder(group, gIdx)
          }, (group: OptionGroup, gIdx: number) => this.getOptionGroupKey(gIdx) + '_' + this.itemMsg.revision.toString())
        }
        .width('100%')
      }

      if (this.itemMsg.permission !== null) {
        this.PermissionCardBuilder(this.itemMsg.permission)
      }

      if (!this.itemMsg.streaming && (this.itemMsg.text.trim().length > 0 || (this.isLastAssistantMessage() && !this.chatStreaming))) {
        Row({ space: 10 }) {
          if (this.itemMsg.text.trim().length > 0) {
            Text(this.copiedBlockKey === this.msgKey + '_full' ? '已复制 ✓' : '复制全文')
              .fontSize(12)
              .fontColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.success : this.colors.faint)
              .padding({ left: 9, right: 9, top: 4, bottom: 4 })
              .borderRadius(6)
              .backgroundColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.successSoft : this.colors.surface)
              .border({ width: 0.5, color: this.colors.border })
              .onClick(() => {
                this.copyTextToPasteboard(this.msgKey + '_full', this.itemMsg.text);
              })
          }

          if (this.isLastAssistantMessage() && !this.chatStreaming) {
            Text('重新生成')
              .fontSize(12)
              .fontColor(this.colors.muted)
              .padding({ left: 9, right: 9, top: 4, bottom: 4 })
              .borderRadius(6)
              .backgroundColor(this.colors.surface)
              .border({ width: 0.5, color: this.colors.border })
              .onClick(() => {
                triggerConfirmTap();
                this.onRegenerateMessage(this.itemMsg);
              })
          }
        }
        .width('100%')
        .padding({ top: 2 })
        .alignItems(VerticalAlign.Center)
      }
    }
    .width('100%')
    .alignItems(HorizontalAlign.Start)
    .padding({ left: 16, right: 16 })
  }

  build() {
    Column() {
      if (this.itemMsg.role === 'user') {
        this.UserMessageBuilder()
      } else if (this.itemMsg.role === 'system') {
        Row() {
          Text(this.itemMsg.text)
            .fontSize(12)
            .fontColor(this.colors.faint)
            .padding({ left: 12, right: 12, top: 5, bottom: 5 })
            .backgroundColor(this.colors.surface)
            .borderRadius(999)
            .border({ width: 0.5, color: this.colors.border })
        }
        .width('100%')
        .justifyContent(FlexAlign.Center)
        .padding({ left: 16, right: 16 })
      } else if (this.itemMsg.role === 'permission' && this.itemMsg.permission !== null) {
        Column() {
          this.PermissionCardBuilder(this.itemMsg.permission)
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      } else {
        this.AssistantContentBuilder()
      }
    }
    .width('100%')
  }
}

@Component
export struct ChatView {
  api: ClarvyApiClient = new ClarvyApiClient(new ClarvyStore());
  @Prop @Watch('onColorsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop messages: ChatMessage[] = [];
  @Prop @Watch('onMessageTickUpdated') messageTick: number = 0;
  @Prop changedMsgId: string = '';
  @Prop @Watch('onStreamingChanged') streaming: boolean = false;
  @Prop turnStatus: string = '';
  @Prop turnDetail: string = '';
  @Prop connectionState: string = 'DISCONNECTED';
  @Prop models: ModelInfo[] = [];
  @Prop selectedModelId: string = '';
  @Prop selectedEffort: string = '';
  @Prop @Watch('onExternalModelPickerTrigger') openModelPickerTick: number = 0;

  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onStopGeneration: () => void = () => {};
  onSelectModel: (modelId: string, effort: string) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenWorkbench: (path: string) => void = () => {};
  onRespondPermission: (
    requestId: string,
    allow: boolean,
    message: string,
    answers: Map<string, string>
  ) => void = () => {};

  @Provide('clarvy_chat_colors') providedColors: ThemeColors = resolveThemeColors('light', false);
  @Provide('clarvy_msg_signal') msgSignal: string = '';
  @Provide('clarvy_last_assistant_key') lastAssistantKey: string = '';
  @Provide('clarvy_chat_streaming') chatStreaming: boolean = false;

  @State draftText: string = '';
  @State pendingMedia: MediaAttachment[] = [];
  @State nextSuggestions: string[] = [];
  @State isAtBottom: boolean = true;

  @State activeSheet: string = ''; // '' | 'model' | 'attach'
  @State sheetVisible: boolean = false;

  @State pickerModelId: string = '';
  @State pickerEffort: string = '';

  @State attachMode: number = 0; // 0: note/text, 1: link
  @State attachTitleInput: string = '';
  @State attachBodyInput: string = '';
  @State attachUploading: boolean = false;

  @State previewImageUrl: string = '';
  @State previewImageTitle: string = '';

  private listScroller: Scroller = new Scroller();
  private quickPrompts: QuickPromptCard[] = createQuickPrompts();
  private scrollTimer: number = -1;
  private prevFirstMsgKey: string = '';
  private messageMap: Map<string, ChatMessage> = new Map<string, ChatMessage>();

  aboutToAppear(): void {
    this.providedColors = this.colors;
    this.chatStreaming = this.streaming;
    this.rebuildMessageIndex();
    this.refreshNextSuggestions();
  }

  aboutToDisappear(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = -1;
    }
  }

  onColorsChanged(): void {
    this.providedColors = this.colors;
  }

  onStreamingChanged(): void {
    this.chatStreaming = this.streaming;
    this.refreshNextSuggestions();
  }

  private getStableMsgKey(m: ChatMessage): string {
    return m.localKey.length > 0 ? m.localKey : m.id;
  }

  private rebuildMessageIndex(): void {
    this.messageMap.clear();
    let lastAsstKey: string = '';
    for (let i: number = 0; i < this.messages.length; i++) {
      const m: ChatMessage = this.messages[i];
      const stableKey: string = this.getStableMsgKey(m);
      this.messageMap.set(stableKey, m);
      if (m.id.length > 0 && m.id !== stableKey) {
        this.messageMap.set(m.id, m);
      }
      if (m.role === 'assistant') {
        lastAsstKey = stableKey;
      }
    }
    this.lastAssistantKey = lastAsstKey;
    if (this.messages.length > 0) {
      this.prevFirstMsgKey = this.getStableMsgKey(this.messages[0]);
    } else {
      this.prevFirstMsgKey = '';
    }
  }

  onMessageTickUpdated(): void {
    const count: number = this.messages.length;
    if (count === 0) {
      this.messageMap.clear();
      this.prevFirstMsgKey = '';
      this.lastAssistantKey = '';
      this.nextSuggestions = [];
      this.isAtBottom = true;
      return;
    }

    const firstKey: string = this.getStableMsgKey(this.messages[0]);
    const switchedSession: boolean = this.prevFirstMsgKey.length > 0 && firstKey !== this.prevFirstMsgKey;

    this.rebuildMessageIndex();
    this.chatStreaming = this.streaming;

    let targetKey: string = '*';
    if (this.changedMsgId.length > 0 && !switchedSession) {
      const targetMsg: ChatMessage | null = this.findMessageByKey(this.changedMsgId);
      if (targetMsg !== null) {
        targetKey = this.getStableMsgKey(targetMsg);
      }
    }
    this.msgSignal = targetKey + '|' + this.messageTick.toString();

    if (switchedSession) {
      this.isAtBottom = true;
    }

    this.refreshNextSuggestions();
    if (this.isAtBottom) {
      this.scheduleScrollToBottom();
    }
  }

  private scheduleScrollToBottom(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
    }
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = -1;
      if (this.isAtBottom && this.messages.length > 0) {
        this.listScroller.scrollEdge(Edge.Bottom);
      }
    }, 45);
  }

  private handleListScrollIndex(start: number, end: number): void {
    if (this.messages.length === 0) {
      this.isAtBottom = true;
      return;
    }
    this.isAtBottom = end >= this.messages.length - 1;
  }

  private scrollToBottomNow(): void {
    triggerLightTap();
    this.isAtBottom = true;
    this.listScroller.scrollEdge(Edge.Bottom);
  }

  private findMessageByKey(key: string): ChatMessage | null {
    const mapped: ChatMessage | undefined = this.messageMap.get(key);
    if (mapped !== undefined) {
      return mapped;
    }
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const m: ChatMessage = this.messages[i];
      if (m.id === key || m.localKey === key) {
        return m;
      }
    }
    return null;
  }

  private refreshNextSuggestions(): void {
    if (this.streaming || this.messages.length === 0) {
      if (this.nextSuggestions.length > 0) {
        this.nextSuggestions = [];
      }
      return;
    }
    for (let i: number = this.messages.length - 1; i >= 0; i--) {
      const m: ChatMessage = this.messages[i];
      if (m.role !== 'assistant') {
        continue;
      }
      let raw: string = m.nextSuggestion.trim();
      if (raw.length === 0 && m.text.length > 0) {
        const parsed: ParsedAssistant = getCachedParsedAssistant(m);
        raw = parsed.nextSuggestion.trim();
      }
      if (raw.length === 0) {
        if (this.nextSuggestions.length > 0) {
          this.nextSuggestions = [];
        }
        return;
      }
      const lines: string[] = raw.split('\n');
      const chips: string[] = [];
      for (let j: number = 0; j < lines.length; j++) {
        const clean: string = lines[j].trim();
        if (clean.length > 0 && chips.length < 4) {
          chips.push(clean);
        }
      }
      this.nextSuggestions = chips;
      return;
    }
    if (this.nextSuggestions.length > 0) {
      this.nextSuggestions = [];
    }
  }

  onExternalModelPickerTrigger(): void {
    if (this.openModelPickerTick > 0) {
      this.openModelPicker();
    }
  }

  private openModelPicker(): void {
    triggerLightTap();
    this.pickerModelId = this.selectedModelId;
    if (this.pickerModelId.length === 0 && this.models.length > 0) {
      this.pickerModelId = this.models[0].id;
    }
    this.pickerEffort = this.selectedEffort;
    this.activeSheet = 'model';
    this.sheetVisible = true;
  }

  private openAttachSheet(): void {
    triggerLightTap();
    this.attachMode = 0;
    this.attachTitleInput = '';
    this.attachBodyInput = '';
    this.activeSheet = 'attach';
    this.sheetVisible = true;
  }

  private closeActiveSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
  }

  private buildSheetOptions(): SheetOptions {
    const opts: SheetOptions = {
      detents: [SheetSize.MEDIUM, SheetSize.LARGE],
      dragBar: true,
      backgroundColor: this.colors.elevated,
      preferType: SheetType.BOTTOM,
      onDisappear: () => {
        this.sheetVisible = false;
        this.activeSheet = '';
      }
    };
    return opts;
  }

  private getModelDisplayLabel(): string {
    let name: string = '默认模型';
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.selectedModelId) {
        name = this.models[i].displayName.length > 0 ? this.models[i].displayName : this.models[i].id;
        break;
      }
    }
    if (name === '默认模型' && this.selectedModelId.length > 0) {
      name = this.selectedModelId;
    }
    if (name.length > 18) {
      name = name.substring(0, 18) + '…';
    }
    const effortLabel: string = this.formatEffortShort(this.selectedEffort);
    if (effortLabel.length > 0) {
      return name + ' · ' + effortLabel;
    }
    return name;
  }

  private formatEffortShort(effort: string): string {
    if (effort === 'low') {
      return '快捷';
    }
    if (effort === 'medium') {
      return '均衡';
    }
    if (effort === 'high') {
      return '深度';
    }
    if (effort === 'xhigh') {
      return '极深';
    }
    if (effort === 'max') {
      return '最大';
    }
    return '';
  }

  private formatEffortFull(effort: string): string {
    if (effort === '') {
      return '默认';
    }
    if (effort === 'low') {
      return '快捷响应';
    }
    if (effort === 'medium') {
      return '均衡思考';
    }
    if (effort === 'high') {
      return '深度思考';
    }
    if (effort === 'xhigh') {
      return '极深思考';
    }
    if (effort === 'max') {
      return '最大深度';
    }
    return effort;
  }

  private getPickerSupportedEfforts(): string[] {
    for (let i: number = 0; i < this.models.length; i++) {
      if (this.models[i].id === this.pickerModelId) {
        const list: string[] = [''];
        for (let j: number = 0; j < this.models[i].supportedEfforts.length; j++) {
          list.push(this.models[i].supportedEfforts[j]);
        }
        return list;
      }
    }
    return ['', 'low', 'medium', 'high'];
  }

  private getModelFeatureHint(m: ModelInfo): string {
    const hints: string[] = [];
    if (m.contextWindow >= 100000) {
      hints.push('长文本');
    }
    if (m.supportsVision) {
      hints.push('支持图片');
    }
    return hints.join(' · ');
  }

  private getPhaseStatusLabel(): string {
    const label: string = humanizeStageStatus(this.turnStatus, this.turnDetail);
    if (label.length > 0) {
      return label;
    }
    if (this.streaming) {
      return '正在处理你的请求...';
    }
    return '';
  }

  private shouldShowStatusStrip(): boolean {
    return this.streaming || this.getPhaseStatusLabel().length > 0;
  }

  private canSendNow(): boolean {
    if (this.streaming) {
      return false;
    }
    return this.draftText.trim().length > 0 || this.pendingMedia.length > 0;
  }

  private handlePrimaryAction(): void {
    if (this.streaming) {
      triggerConfirmTap();
      this.onStopGeneration();
      return;
    }
    if (!this.canSendNow()) {
      return;
    }
    triggerConfirmTap();
    this.isAtBottom = true;
    const textToSend: string = this.draftText.trim();
    const mediaToSend: MediaAttachment[] = this.pendingMedia.slice();
    this.draftText = '';
    this.pendingMedia = [];
    this.onSendMessage(textToSend, mediaToSend);
  }

  private handleOptionSend(text: string, media: MediaAttachment[]): void {
    if (this.streaming) {
      return;
    }
    this.isAtBottom = true;
    this.onSendMessage(text, media);
  }

  private removePendingMedia(index: number): void {
    triggerLightTap();
    const next: MediaAttachment[] = [];
    for (let i: number = 0; i < this.pendingMedia.length; i++) {
      if (i !== index) {
        next.push(this.pendingMedia[i]);
      }
    }
    this.pendingMedia = next;
  }

  private confirmAddAttachment(): void {
    if (this.attachUploading) {
      return;
    }
    const body: string = this.attachBodyInput.trim();
    if (body.length === 0) {
      promptAction.showToast({ message: '请输入需要参考的内容或链接', duration: 1500 });
      return;
    }
    triggerConfirmTap();
    if (this.attachMode === 1) {
      const att: MediaAttachment = new MediaAttachment();
      att.kind = 'file';
      att.filename = this.attachTitleInput.trim().length > 0 ? this.attachTitleInput.trim() : body;
      att.url = body;
      att.mimeType = 'text/plain';
      att.size = body.length;
      const next: MediaAttachment[] = this.pendingMedia.slice();
      next.push(att);
      this.pendingMedia = next;
      this.closeActiveSheet();
      return;
    }

    const rawName: string = this.attachTitleInput.trim().length > 0
      ? this.attachTitleInput.trim()
      : '参考资料-' + (Date.now() % 10000).toString() + '.md';
    const filename: string = rawName.indexOf('.') >= 0 ? rawName : rawName + '.md';
    const buf: ArrayBuffer = encodeUtf8Bytes(body);
    this.attachUploading = true;

    this.api.uploadFile(filename, 'text/markdown', buf).then((res: ApiResult<MediaAttachment>) => {
      this.attachUploading = false;
      if (res.ok && res.data !== null) {
        const next: MediaAttachment[] = this.pendingMedia.slice();
        next.push(res.data);
        this.pendingMedia = next;
        this.closeActiveSheet();
        promptAction.showToast({ message: '资料已添加', duration: 1500 });
      } else {
        this.fallbackAttachNote(filename, body);
      }
    }).catch(() => {
      this.attachUploading = false;
      this.fallbackAttachNote(filename, body);
    });
  }

  private fallbackAttachNote(filename: string, body: string): void {
    const snippet: string = '[' + filename + ']\n' + body;
    this.draftText = this.draftText.trim().length > 0
      ? this.draftText.trim() + '\n\n' + snippet
      : snippet;
    this.closeActiveSheet();
    promptAction.showToast({ message: '已插入到输入框', duration: 1500 });
  }

  private async pickAndUploadImages(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const opts: photoAccessHelper.PhotoSelectOptions = new photoAccessHelper.PhotoSelectOptions();
      opts.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
      opts.maxSelectNumber = 4;
      const photoPicker: photoAccessHelper.PhotoViewPicker = new photoAccessHelper.PhotoViewPicker();
      const result: photoAccessHelper.PhotoSelectResult = await photoPicker.select(opts);
      if (result.photoUris.length === 0) {
        return;
      }
      await this.uploadSelectedUris(result.photoUris, true);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统相册', duration: 1800 });
      }
    }
  }

  private async pickAndUploadFiles(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const opts: picker.DocumentSelectOptions = new picker.DocumentSelectOptions();
      opts.maxSelectNumber = 4;
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const docPicker: picker.DocumentViewPicker = new picker.DocumentViewPicker(ctx);
      const uris: string[] = await docPicker.select(opts);
      if (uris.length === 0) {
        return;
      }
      await this.uploadSelectedUris(uris, false);
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '无法打开系统文件选择器', duration: 1800 });
      }
    }
  }

  private async uploadSelectedUris(uris: string[], forceImage: boolean): Promise<void> {
    this.attachUploading = true;
    let uploadedCount: number = 0;
    let oversizedCount: number = 0;
    let failedCount: number = 0;

    for (let i: number = 0; i < uris.length; i++) {
      const uri: string = uris[i];
      const filename: string = extractFilenameFromUri(uri, forceImage);
      const mimeType: string = guessMimeTypeFromName(filename, forceImage);
      const readRes: UriReadResult = readUriToArrayBuffer(uri);
      if (!readRes.ok) {
        if (readRes.oversized) {
          oversizedCount += 1;
        } else {
          failedCount += 1;
        }
        continue;
      }
      const uploadRes: ApiResult<MediaAttachment> = await this.api.uploadFile(filename, mimeType, readRes.buffer);
      if (uploadRes.ok && uploadRes.data !== null) {
        const next: MediaAttachment[] = this.pendingMedia.slice();
        next.push(uploadRes.data);
        this.pendingMedia = next;
        uploadedCount += 1;
      } else {
        failedCount += 1;
      }
    }

    this.attachUploading = false;
    if (uploadedCount > 0) {
      this.closeActiveSheet();
      const extra: string = oversizedCount > 0 ? '（已跳过超过 20MB 的文件）' : '';
      promptAction.showToast({ message: '已添加 ' + uploadedCount.toString() + ' 个附件' + extra, duration: 1800 });
    } else if (oversizedCount > 0) {
      promptAction.showToast({ message: '单个文件不能超过 20MB', duration: 2000 });
    } else if (failedCount > 0) {
      promptAction.showToast({ message: '上传附件失败，请稍后重试', duration: 2000 });
    }
  }

  @Builder
  EmptyWelcomeBuilder() {
    Scroll() {
      Column({ space: 18 }) {
        Column({ space: 10 }) {
          Stack({ alignContent: Alignment.Center }) {
            Column()
              .width(46)
              .height(46)
              .borderRadius(13)
              .linearGradient({
                angle: 135,
                colors: [
                  ['#7EC2FF', 0.0],
                  ['#2C84EC', 1.0]
                ]
              })
            Text('C')
              .fontSize(23)
              .fontWeight(FontWeight.Bold)
              .fontColor('#F7F8FA')
          }
          .width(46)
          .height(46)

          Text('你好，今天想推进什么？')
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.fg)
          Text('让复杂，从简。')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .width('100%')
        .alignItems(HorizontalAlign.Center)
        .margin({ top: 36, bottom: 8 })

        Column({ space: 10 }) {
          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[0])
            this.QuickPromptCardBuilder(this.quickPrompts[1])
          }
          .width('100%')

          Row({ space: 10 }) {
            this.QuickPromptCardBuilder(this.quickPrompts[2])
            this.QuickPromptCardBuilder(this.quickPrompts[3])
          }
          .width('100%')
        }
        .width('100%')
        .padding({ left: 16, right: 16 })
      }
      .width('100%')
      .padding({ bottom: 24 })
    }
    .width('100%')
    .layoutWeight(1)
    .scrollBar(BarState.Off)
    .edgeEffect(EdgeEffect.Spring)
  }

  @Builder
  QuickPromptCardBuilder(card: QuickPromptCard) {
    Column({ space: 6 }) {
      Text(card.tag)
        .fontSize(11)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.accent)
        .padding({ left: 7, right: 7, top: 2, bottom: 2 })
        .borderRadius(4)
        .backgroundColor(this.colors.accentSoft)

      Text(card.title)
        .fontSize(13.5)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.colors.fg)
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })

      Text(card.desc)
        .fontSize(12)
        .fontColor(this.colors.faint)
        .lineHeight(17)
        .maxLines(2)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
    }
    .layoutWeight(1)
    .alignItems(HorizontalAlign.Start)
    .padding(12)
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 1, color: this.colors.border })
    .onClick(() => {
      triggerLightTap();
      this.draftText = card.prompt;
    })
  }

  @Builder
  ModelPickerSheetBuilder() {
    Column({ space: 14 }) {
      Row() {
        Text('模型与思考深度')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('完成')
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.accent)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerConfirmTap();
            this.closeActiveSheet();
            this.onSelectModel(this.pickerModelId, this.pickerEffort);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Scroll() {
        Column({ space: 8 }) {
          if (this.models.length === 0) {
            Text('当前将使用默认智能模型为你服务。')
              .fontSize(13)
              .fontColor(this.colors.faint)
              .padding({ top: 12, bottom: 12 })
          } else {
            ForEach(this.models, (m: ModelInfo) => {
              Row({ space: 10 }) {
                Column({ space: 4 }) {
                  Row({ space: 6 }) {
                    Text(m.displayName.length > 0 ? m.displayName : m.id)
                      .fontSize(14.5)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(m.locked ? this.colors.faint : this.colors.fg)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                    if (m.promoLabel.length > 0) {
                      Text(m.promoLabel)
                        .fontSize(10.5)
                        .fontColor(this.colors.accent)
                        .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        .backgroundColor(this.colors.accentSoft)
                        .borderRadius(4)
                    }
                    if (m.degraded) {
                      Text('当前较繁忙')
                        .fontSize(10.5)
                        .fontColor(this.colors.warning)
                        .padding({ left: 6, right: 6, top: 1, bottom: 1 })
                        .backgroundColor(this.colors.warningSoft)
                        .borderRadius(4)
                    }
                  }
                  .alignItems(VerticalAlign.Center)

                  if (this.getModelFeatureHint(m).length > 0) {
                    Text(this.getModelFeatureHint(m))
                      .fontSize(11.5)
                      .fontColor(this.colors.faint)
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                if (this.pickerModelId === m.id) {
                  Text('✓')
                    .fontSize(16)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.colors.accent)
                } else if (m.locked) {
                  Text(m.minPlanName.length > 0 ? m.minPlanName : '未解锁')
                    .fontSize(11)
                    .fontColor(this.colors.faint)
                }
              }
              .width('100%')
              .padding({ left: 12, right: 12, top: 11, bottom: 11 })
              .borderRadius(12)
              .backgroundColor(this.pickerModelId === m.id ? this.colors.accentSoft : this.colors.bg)
              .border({
                width: 1,
                color: this.pickerModelId === m.id ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                if (!m.locked) {
                  triggerLightTap();
                  this.pickerModelId = m.id;
                }
              })
            }, (m: ModelInfo) => m.id)
          }
        }
        .width('100%')
      }
      .width('100%')
      .constraintSize({ maxHeight: 260 })
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)

      Column({ space: 8 }) {
        Text('思考深度')
          .fontSize(13)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .width('100%')

        Scroll() {
          Row({ space: 8 }) {
            ForEach(this.getPickerSupportedEfforts(), (eff: string) => {
              Text(this.formatEffortFull(eff))
                .fontSize(12.5)
                .fontWeight(this.pickerEffort === eff ? FontWeight.Medium : FontWeight.Regular)
                .fontColor(this.pickerEffort === eff ? this.colors.accent : this.colors.muted)
                .padding({ left: 13, right: 13, top: 8, bottom: 8 })
                .borderRadius(999)
                .backgroundColor(this.pickerEffort === eff ? this.colors.accentSoft : this.colors.bg)
                .border({
                  width: 1,
                  color: this.pickerEffort === eff ? this.colors.accent : this.colors.border
                })
                .onClick(() => {
                  triggerLightTap();
                  this.pickerEffort = eff;
                })
            }, (eff: string) => 'eff_' + eff)
          }
        }
        .width('100%')
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  AttachmentSheetBuilder() {
    Column({ space: 12 }) {
      Row() {
        Text('添加资料')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('关闭')
          .fontSize(13.5)
          .fontColor(this.colors.muted)
          .onClick(() => {
            if (!this.attachUploading) {
              triggerLightTap();
              this.closeActiveSheet();
            }
          })
      }
      .width('100%')

      Row({ space: 10 }) {
        Row({ space: 6 }) {
          Text('🖼')
            .fontSize(15)
          Text('选择图片')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .onClick(() => {
          this.pickAndUploadImages();
        })

        Row({ space: 6 }) {
          Text('📎')
            .fontSize(15)
          Text('选择文件')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .height(44)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.surface)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .onClick(() => {
          this.pickAndUploadFiles();
        })
      }
      .width('100%')

      Row({ space: 6 }) {
        Text('粘贴文字或笔记')
          .layoutWeight(1)
          .height(36)
          .textAlign(TextAlign.Center)
          .fontSize(13)
          .fontWeight(this.attachMode === 0 ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(this.attachMode === 0 ? this.colors.fg : this.colors.muted)
          .backgroundColor(this.attachMode === 0 ? this.colors.surface : Color.Transparent)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.attachMode = 0;
          })

        Text('添加链接')
          .layoutWeight(1)
          .height(36)
          .textAlign(TextAlign.Center)
          .fontSize(13)
          .fontWeight(this.attachMode === 1 ? FontWeight.Medium : FontWeight.Regular)
          .fontColor(this.attachMode === 1 ? this.colors.fg : this.colors.muted)
          .backgroundColor(this.attachMode === 1 ? this.colors.surface : Color.Transparent)
          .borderRadius(8)
          .onClick(() => {
            triggerLightTap();
            this.attachMode = 1;
          })
      }
      .width('100%')
      .padding(3)
      .backgroundColor(this.colors.sidebar)
      .borderRadius(10)

      TextInput({
        text: this.attachTitleInput,
        placeholder: '标题（可选）'
      })
        .width('100%')
        .height(44)
        .fontSize(14)
        .fontColor(this.colors.fg)
        .placeholderColor(this.colors.faint)
        .backgroundColor(this.colors.bg)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .padding({ left: 12, right: 12 })
        .onChange((val: string) => {
          this.attachTitleInput = val;
        })

      TextArea({
        text: this.attachBodyInput,
        placeholder: this.attachMode === 0 ? '粘贴需要参考的内容...' : '输入网页链接...'
      })
        .width('100%')
        .height(104)
        .fontSize(14)
        .fontColor(this.colors.fg)
        .placeholderColor(this.colors.faint)
        .backgroundColor(this.colors.bg)
        .borderRadius(10)
        .border({ width: 1, color: this.colors.borderStrong })
        .padding(12)
        .onChange((val: string) => {
          this.attachBodyInput = val;
        })

      Row({ space: 8 }) {
        if (this.attachUploading) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.colors.primaryFg)
        }
        Text(this.attachUploading ? '正在添加...' : '添加到对话')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.primaryFg)
      }
      .width('100%')
      .height(46)
      .justifyContent(FlexAlign.Center)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.colors.primary)
      .borderRadius(12)
      .onClick(() => {
        this.confirmAddAttachment();
      })
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  ActiveSheetBuilder() {
    if (this.activeSheet === 'model') {
      this.ModelPickerSheetBuilder()
    } else if (this.activeSheet === 'attach') {
      this.AttachmentSheetBuilder()
    }
  }

  @Builder
  ImagePreviewOverlayBuilder() {
    if (this.previewImageUrl.length > 0) {
      Stack({ alignContent: Alignment.TopStart }) {
        Column()
          .width('100%')
          .height('100%')
          .backgroundColor('#F2000000')
          .onClick(() => {
            this.previewImageUrl = '';
            this.previewImageTitle = '';
          })

        Column() {
          Image(this.previewImageUrl)
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .padding({ top: 56, bottom: 32, left: 12, right: 12 })
        .onClick(() => {
          this.previewImageUrl = '';
          this.previewImageTitle = '';
        })

        Row({ space: 10 }) {
          Text(this.previewImageTitle.length > 0 ? this.previewImageTitle : '图片预览')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .layoutWeight(1)

          Text('关闭')
            .fontSize(14)
            .fontWeight(FontWeight.Medium)
            .fontColor('#FFFFFF')
            .padding({ left: 12, right: 12, top: 6, bottom: 6 })
            .backgroundColor('#33FFFFFF')
            .borderRadius(999)
            .onClick(() => {
              triggerLightTap();
              this.previewImageUrl = '';
              this.previewImageTitle = '';
            })
        }
        .width('100%')
        .height(52)
        .padding({ left: 16, right: 16 })
        .alignItems(VerticalAlign.Center)
      }
      .width('100%')
      .height('100%')
    }
  }

  build() {
    Stack({ alignContent: Alignment.TopStart }) {
      Column({ space: 0 }) {
        // Message List or Empty Welcome State + Floating Scroll-to-Bottom Pill
        if (this.messages.length === 0) {
          this.EmptyWelcomeBuilder()
        } else {
          Stack({ alignContent: Alignment.BottomEnd }) {
            List({ space: 18, scroller: this.listScroller }) {
              ForEach(this.messages, (msg: ChatMessage) => {
                ListItem() {
                  ChatMessageItem({
                    api: this.api,
                    msgKey: this.getStableMsgKey(msg),
                    initialMsg: msg,
                    getMessageByKey: (key: string): ChatMessage | null => {
                      return this.findMessageByKey(key);
                    },
                    onSendMessage: (text: string, media: MediaAttachment[]) => {
                      this.handleOptionSend(text, media);
                    },
                    onRetryUserMessage: (failedMsg: ChatMessage) => {
                      this.onRetryUserMessage(failedMsg);
                    },
                    onRegenerateMessage: (asstMsg: ChatMessage) => {
                      this.onRegenerateMessage(asstMsg);
                    },
                    onOpenWorkbench: (path: string) => {
                      this.onOpenWorkbench(path);
                    },
                    onPreviewImage: (signedUrl: string, title: string) => {
                      this.previewImageUrl = signedUrl;
                      this.previewImageTitle = title;
                    },
                    onRespondPermission: (
                      requestId: string,
                      allow: boolean,
                      message: string,
                      answers: Map<string, string>
                    ) => {
                      this.onRespondPermission(requestId, allow, message, answers);
                    }
                  })
                }
              }, (msg: ChatMessage) => this.getStableMsgKey(msg))
            }
            .width('100%')
            .height('100%')
            .padding({ top: 14, bottom: 10 })
            .scrollBar(BarState.Off)
            .edgeEffect(EdgeEffect.Spring)
            .onScrollIndex((start: number, end: number) => {
              this.handleListScrollIndex(start, end);
            })
            .onReachEnd(() => {
              this.isAtBottom = true;
            })

            if (!this.isAtBottom) {
              Text('回到底部 ↓')
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.fg)
                .padding({ left: 12, right: 12, top: 7, bottom: 7 })
                .backgroundColor(this.colors.elevated)
                .borderRadius(999)
                .border({ width: 1, color: this.colors.borderStrong })
                .shadow({
                  radius: 10,
                  color: this.colors.shadowPop,
                  offsetX: 0,
                  offsetY: 2
                })
                .margin({ right: 14, bottom: 10 })
                .onClick(() => {
                  this.scrollToBottomNow();
                })
            }
          }
          .width('100%')
          .layoutWeight(1)
        }

        // Live Phase Status Bar
        if (this.shouldShowStatusStrip()) {
          Row({ space: 8 }) {
            LoadingProgress()
              .width(13)
              .height(13)
              .color(this.colors.accent)
            Text(this.getPhaseStatusLabel())
              .fontSize(12)
              .fontColor(this.colors.muted)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
          }
          .width('100%')
          .padding({ left: 18, right: 18, top: 4, bottom: 6 })
          .alignItems(VerticalAlign.Center)
        }

        // Cached Next Prediction Chips (computed once per non-streaming update)
        if (this.nextSuggestions.length > 0) {
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.nextSuggestions, (chip: string, chipIdx: number) => {
                Text(chip)
                  .fontSize(12.5)
                  .fontColor(this.colors.muted)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 260 })
                  .padding({ left: 12, right: 12, top: 7, bottom: 7 })
                  .backgroundColor(this.colors.surface)
                  .borderRadius(999)
                  .border({ width: 1, color: this.colors.border })
                  .onClick(() => {
                    triggerLightTap();
                    this.draftText = chip;
                  })
              }, (chip: string, chipIdx: number) => 'next_' + chipIdx.toString() + '_' + chip)
            }
            .padding({ left: 14, right: 14 })
          }
          .width('100%')
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
          .margin({ bottom: 8 })
        }

        // Floating Composite Input Box
        Column() {
          Column({ space: 4 }) {
            if (this.pendingMedia.length > 0) {
              Scroll() {
                Row({ space: 8 }) {
                  ForEach(this.pendingMedia, (att: MediaAttachment, idx: number) => {
                    Row({ space: 6 }) {
                      Text(isImageAttachment(att) ? '图' : '文')
                        .fontSize(10.5)
                        .fontWeight(FontWeight.Medium)
                        .fontColor(this.colors.accent)
                      Text(att.filename.length > 0 ? att.filename : '资料')
                        .fontSize(12)
                        .fontColor(this.colors.fg)
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                        .constraintSize({ maxWidth: 140 })
                      Text('×')
                        .fontSize(14)
                        .fontColor(this.colors.faint)
                        .padding({ left: 2, right: 2 })
                        .onClick(() => {
                          this.removePendingMedia(idx);
                        })
                    }
                    .padding({ left: 10, right: 8, top: 5, bottom: 5 })
                    .backgroundColor(this.colors.bg)
                    .borderRadius(8)
                    .border({ width: 1, color: this.colors.border })
                  }, (att: MediaAttachment, idx: number) => 'pm_' + idx.toString() + '_' + att.filename + '_' + att.url)
                }
                .padding({ left: 12, right: 12, top: 10, bottom: 2 })
              }
              .width('100%')
              .scrollable(ScrollDirection.Horizontal)
              .scrollBar(BarState.Off)
            }

            TextArea({ text: this.draftText, placeholder: '发消息给从简...' })
              .width('100%')
              .constraintSize({ minHeight: 44, maxHeight: 118 })
              .fontSize(15)
              .fontColor(this.colors.fg)
              .placeholderColor(this.colors.faint)
              .caretColor(this.colors.accent)
              .backgroundColor(Color.Transparent)
              .padding({ left: 14, right: 14, top: 10, bottom: 4 })
              .onChange((val: string) => {
                this.draftText = val;
              })

            Row({ space: 8 }) {
              Stack({ alignContent: Alignment.Center }) {
                Text('+')
                  .fontSize(20)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.muted)
              }
              .width(36)
              .height(36)
              .borderRadius(999)
              .backgroundColor(this.colors.hover)
              .onClick(() => {
                this.openAttachSheet();
              })

              Row({ space: 4 }) {
                Text(this.getModelDisplayLabel())
                  .fontSize(12)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.muted)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 180 })
                Text('▾')
                  .fontSize(10.5)
                  .fontColor(this.colors.faint)
              }
              .height(32)
              .padding({ left: 11, right: 10 })
              .borderRadius(999)
              .backgroundColor(this.colors.hover)
              .alignItems(VerticalAlign.Center)
              .onClick(() => {
                this.openModelPicker();
              })

              Blank()

              Stack({ alignContent: Alignment.Center }) {
                if (this.streaming) {
                  Column()
                    .width(10)
                    .height(10)
                    .borderRadius(2.5)
                    .backgroundColor(this.colors.primaryFg)
                } else {
                  Text('↑')
                    .fontSize(17)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.canSendNow() ? this.colors.primaryFg : this.colors.faint)
                }
              }
              .width(34)
              .height(34)
              .borderRadius(999)
              .backgroundColor(this.streaming || this.canSendNow() ? this.colors.primary : this.colors.skeleton)
              .onClick(() => {
                this.handlePrimaryAction();
              })
            }
            .width('100%')
            .height(44)
            .padding({ left: 10, right: 10, bottom: 6 })
            .alignItems(VerticalAlign.Center)
          }
          .width('100%')
          .backgroundColor(this.colors.surface)
          .borderRadius(16)
          .border({ width: 1, color: this.colors.borderStrong })
          .shadow({
            radius: 14,
            color: this.colors.shadowPop,
            offsetX: 0,
            offsetY: 3
          })
        }
        .width('100%')
        .padding({ left: 12, right: 12, bottom: 8 })
      }
      .width('100%')
      .height('100%')
      .backgroundColor(this.colors.bg)

      this.ImagePreviewOverlayBuilder()
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.colors.bg)
    .bindSheet(this.sheetVisible, this.ActiveSheetBuilder(), this.buildSheetOptions())
  }
}
