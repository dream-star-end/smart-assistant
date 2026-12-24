import { common, Want } from '@kit.AbilityKit';
import { camera, cameraPicker } from '@kit.CameraKit';
import { BusinessError, pasteboard } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { promptAction } from '@kit.ArkUI';
import photoAccessHelper from '@ohos.file.photoAccessHelper';
import {
  ChatMessage,
  InlineSpan,
  isServiceRestartCode,
  MarkdownBlock,
  MediaAttachment,
  ModelInfo,
  OptionGroup,
  OptionItem,
  PermissionRequestItem,
  ToolItem
} from '../model/Models';
import {
  clearInlineSpanCache,
  parseAssistantMarkdown,
  ParsedAssistant,
  parseInlineSpans
} from '../model/MarkdownParser';
import { ApiResult, ClarvyApiClient, getSharedApiClient } from '../net/ClarvyApiClient';
import { resolveThemeColors, ThemeColors } from '../theme/ThemePalette';
import {
  humanizeError,
  humanizePermissionSummary,
  humanizeStageStatus,
  humanizeToolActionLabel,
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
  revision: number = -1;
  text: string = '';
  streaming: boolean = false;
  parsed: ParsedAssistant = new ParsedAssistant();
}

const assistantParseCache: Map<string, ParsedCacheEntry> = new Map<string, ParsedCacheEntry>();
const assistantParseCacheOrder: string[] = [];

export function clearAssistantParseCache(): void {
  assistantParseCache.clear();
  assistantParseCacheOrder.length = 0;
  clearInlineSpanCache();
}

function getCachedParsedAssistant(msg: ChatMessage): ParsedAssistant {
  // Fast path 1: reuse pre-parsed result attached by ChatStreamController / ClarvyApiClient (zero double parse)
  if (
    msg.parsedCache !== null &&
    msg.parsedCacheText === msg.text &&
    msg.parsedCacheStreaming === msg.streaming
  ) {
    return msg.parsedCache;
  }

  // Fast path 2: per-message-id cache slot (in-place overwrite during streaming prevents cache avalanche)
  const cacheKey: string = msg.id.length > 0 ? msg.id : (msg.localKey.length > 0 ? msg.localKey : ('anon_' + msg.ts.toString()));
  const existing: ParsedCacheEntry | undefined = assistantParseCache.get(cacheKey);
  if (existing !== undefined && existing.text === msg.text && existing.streaming === msg.streaming) {
    existing.revision = msg.revision;
    return existing.parsed;
  }

  const parsed: ParsedAssistant = parseAssistantMarkdown(msg.text);
  msg.parsedCache = parsed;
  msg.parsedCacheRev = msg.revision;
  msg.parsedCacheText = msg.text;
  msg.parsedCacheStreaming = msg.streaming;

  if (existing !== undefined) {
    existing.revision = msg.revision;
    existing.text = msg.text;
    existing.streaming = msg.streaming;
    existing.parsed = parsed;
    return parsed;
  }

  const entry: ParsedCacheEntry = new ParsedCacheEntry();
  entry.revision = msg.revision;
  entry.text = msg.text;
  entry.streaming = msg.streaming;
  entry.parsed = parsed;
  assistantParseCacheOrder.push(cacheKey);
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

interface UiPayloadObjRowsAltJson {
  rows?: Array<string[] | Record<string, string | number | boolean | null | undefined>>;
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

function sanitizeInteractiveTitle(raw: string): string {
  const trimmed: string = raw.trim();
  if (trimmed.length === 0) {
    return '交互视图';
  }
  if (trimmed.toLowerCase().indexOf('openui') >= 0) {
    return '交互视图';
  }
  return trimmed;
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
    card.rawType = 'interactive';
    card.title = '交互视图';
    card.subtitle = '包含交互式布局，可在完整网页中查看全部内容';
    if (rawJson.startsWith('{')) {
      try {
        const obj: UiPayloadJson = JSON.parse(rawJson) as UiPayloadJson;
        const t: string = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
        if (t.length > 0) {
          card.title = sanitizeInteractiveTitle(t);
        }
        const sub: string = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));
        if (sub.length > 0 && sub.toLowerCase().indexOf('openui') < 0) {
          card.subtitle = sub;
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
    card.subtitle = '可在完整网页中查看全部交互内容';
    return card;
  }

  try {
    const rawParsed: Object = JSON.parse(rawJson) as Object;
    const obj: UiPayloadJson = rawParsed as UiPayloadJson;
    const resolvedType: string = firstNonEmpty(blockUiType, safeStr(obj.type).toLowerCase());
    card.rawType = resolvedType;
    card.title = firstNonEmpty(safeStr(obj.title), safeStr(obj.name));
    card.subtitle = firstNonEmpty(safeStr(obj.subtitle), safeStr(obj.summary));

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
      const rowsAlt: UiPayloadKvRowsAltJson = rawParsed as UiPayloadKvRowsAltJson;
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
      const statAlt: UiPayloadStatAltJson = rawParsed as UiPayloadStatAltJson;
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
        item.delta = firstNonEmpty(
          safeValStr(s.delta),
          safeValStr(s.change),
          firstNonEmpty(safeStr(s.trend), safeStr(s.desc))
        );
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
      const stepAlt: UiPayloadStepAltJson = rawParsed as UiPayloadStepAltJson;
      const src: UiStepEntryJson[] = obj.steps !== undefined && Array.isArray(obj.steps)
        ? obj.steps
        : (stepAlt.items !== undefined && Array.isArray(stepAlt.items) ? stepAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const st: UiStepEntryJson = src[i];
        const item: UiStepItem = new UiStepItem();
        item.title = firstNonEmpty(safeStr(st.title), safeStr(st.label), safeStr(st.name));
        item.desc = firstNonEmpty(
          safeStr(st.desc),
          safeStr(st.description),
          firstNonEmpty(safeStr(st.detail), safeStr(st.text))
        );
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
      const cardAlt: UiPayloadCardAltJson = rawParsed as UiPayloadCardAltJson;
      const src: UiCardEntryJson[] = obj.cards !== undefined && Array.isArray(obj.cards)
        ? obj.cards
        : (cardAlt.items !== undefined && Array.isArray(cardAlt.items) ? cardAlt.items : []);
      for (let i: number = 0; i < src.length; i++) {
        const sc: UiCardEntryJson = src[i];
        const item: UiSubCardItem = new UiSubCardItem();
        item.title = firstNonEmpty(safeStr(sc.title), safeStr(sc.label), safeStr(sc.name));
        item.desc = firstNonEmpty(
          safeStr(sc.desc),
          safeStr(sc.description),
          firstNonEmpty(safeStr(sc.subtitle), safeStr(sc.text))
        );
        item.badge = firstNonEmpty(
          safeStr(sc.badge),
          safeStr(sc.tag),
          firstNonEmpty(safeStr(sc.meta), safeValStr(sc.value))
        );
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
      const colKeys: string[] = [];
      if (obj.headers !== undefined && Array.isArray(obj.headers)) {
        for (let i: number = 0; i < obj.headers.length; i++) {
          const h: string = safeValStr(obj.headers[i]);
          headers.push(h);
          colKeys.push(h);
        }
      } else if (obj.columns !== undefined && Array.isArray(obj.columns)) {
        const colObjAlt: UiPayloadColObjAltJson = rawParsed as UiPayloadColObjAltJson;
        for (let i: number = 0; i < obj.columns.length; i++) {
          const colVal: string = obj.columns[i];
          if (typeof colVal === 'string') {
            const h: string = colVal.trim();
            headers.push(h);
            colKeys.push(h);
          } else if (colObjAlt.columns !== undefined && i < colObjAlt.columns.length) {
            const co: UiTableColObjJson = colObjAlt.columns[i];
            const label: string = firstNonEmpty(
              safeStr(co.label),
              safeStr(co.title),
              firstNonEmpty(safeStr(co.name), safeStr(co.key))
            );
            const key: string = firstNonEmpty(safeStr(co.key), safeStr(co.name), label);
            headers.push(label);
            colKeys.push(key);
          }
        }
      }
      card.tableHeaders = headers;
      const objRowsAlt: UiPayloadObjRowsAltJson = rawParsed as UiPayloadObjRowsAltJson;
      if (objRowsAlt.rows !== undefined && Array.isArray(objRowsAlt.rows)) {
        for (let r: number = 0; r < objRowsAlt.rows.length; r++) {
          const rawRow: string[] | Record<string, string | number | boolean | null | undefined> = objRowsAlt.rows[r];
          if (Array.isArray(rawRow)) {
            const cleanRow: string[] = [];
            for (let c: number = 0; c < rawRow.length; c++) {
              cleanRow.push(safeValStr(rawRow[c]));
            }
            card.tableRows.push(cleanRow);
          } else if (rawRow !== undefined && rawRow !== null && typeof rawRow === 'object' && colKeys.length > 0) {
            const rec: Record<string, string | number | boolean | null | undefined> =
              rawRow as Record<string, string | number | boolean | null | undefined>;
            const cleanRow: string[] = [];
            for (let c: number = 0; c < colKeys.length; c++) {
              const cellKey: string = colKeys[c];
              let cellVal: string | number | boolean | null | undefined = rec[cellKey];
              if (cellVal === undefined && c < headers.length && headers[c] !== cellKey) {
                cellVal = rec[headers[c]];
              }
              cleanRow.push(cellVal !== undefined && cellVal !== null ? safeValStr(cellVal) : '');
            }
            card.tableRows.push(cleanRow);
          }
        }
      }
      if (card.tableHeaders.length > 0 || card.tableRows.length > 0) {
        return card;
      }
    }

    // Fallback: chart or complex interactive view -> clean summary card
    card.kind = 'summary';
    card.title = card.title.length > 0 ? sanitizeInteractiveTitle(card.title) : '交互视图';
    if (card.subtitle.length === 0 || card.subtitle.toLowerCase().indexOf('openui') >= 0) {
      card.subtitle = resolvedType === 'chart'
        ? '包含交互式图表，可前往查看完整效果'
        : '包含交互式视图，可前往查看完整内容';
    }
    return card;
  } catch (_err) {
    card.kind = 'summary';
    card.title = '交互视图';
    card.subtitle = '包含交互式视图，可前往查看完整内容';
    return card;
  }
}

function isImageAttachment(att: MediaAttachment): boolean {
  if (att.kind === 'image') {
    return true;
  }
  return att.mimeType.toLowerCase().startsWith('image/');
}

function isImagePathOrExt(rawPath: string): boolean {
  let clean: string = rawPath.trim().toLowerCase();
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  return (
    clean.endsWith('.png') ||
    clean.endsWith('.jpg') ||
    clean.endsWith('.jpeg') ||
    clean.endsWith('.gif') ||
    clean.endsWith('.webp') ||
    clean.endsWith('.bmp') ||
    clean.endsWith('.svg') ||
    clean.endsWith('.avif') ||
    clean.endsWith('.heic') ||
    clean.endsWith('.heif')
  );
}

function getFileTypeBadge(filename: string, mediaKind: string): string {
  if (mediaKind === 'video') {
    return '视频';
  }
  if (mediaKind === 'audio') {
    return '音频';
  }
  const lower: string = filename.trim().toLowerCase();
  const dotIdx: number = lower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext: string = lower.substring(dotIdx + 1).toUpperCase();
    if (ext.length <= 5) {
      return ext;
    }
  }
  return '文件';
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

async function readUriToArrayBufferAsync(uri: string): Promise<UriReadResult> {
  const result: UriReadResult = new UriReadResult();
  let openedFile: fileIo.File | null = null;
  try {
    openedFile = await fileIo.open(uri, fileIo.OpenMode.READ_ONLY);
    const stat: fileIo.Stat = await fileIo.stat(openedFile.fd);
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
      const bytesRead: number = await fileIo.read(openedFile.fd, chunkBuf);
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
        await fileIo.close(openedFile);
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

class UiStatPair {
  index: number = 0;
  left: UiStatItem = new UiStatItem();
  right: UiStatItem | null = null;
}

@Component
struct ChatMessageItem {
  api: ClarvyApiClient = getSharedApiClient();
  msgKey: string = '';
  initialMsg: ChatMessage = new ChatMessage();
  getMessageByKey: (key: string) => ChatMessage | null = () => null;
  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenExploreRoute: (path: string, title: string) => void = () => {};
  onPreviewImage: (signedUrl: string, title: string) => void = () => {};
  onOpenMessageMenu: (msg: ChatMessage, cleanText: string) => void = () => {};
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
  @Consume('clarvy_active_session_id') activeSessionId: string;

  @State itemMsg: ChatMessage = new ChatMessage();
  @State parsed: ParsedAssistant = new ParsedAssistant();
  @State effectiveOptionGroups: OptionGroup[] = [];
  @State signedMediaTick: number = 0;
  @State openingMediaUrl: string = '';

  @State thinkingToggled: boolean = false;
  @State toolsExpanded: boolean = false;
  @State copiedBlockKey: string = '';
  @State selectedOptionKeys: string[] = [];
  @State submittedOptionGroupKeys: string[] = [];
  @State permAnswerKeys: string[] = [];
  @State permOtherOpenKeys: string[] = [];
  @State permCustomTick: number = 0;

  private copyResetTimer: number = -1;
  private lastRevision: number = -1;
  private lastRefId: string = '';
  private parsedUiCards: Map<number, ParsedUiCard> = new Map<number, ParsedUiCard>();
  private signedUrlMap: Map<string, string> = new Map<string, string>();
  private signingInFlight: Map<string, boolean> = new Map<string, boolean>();
  private imageErrorRetried: Map<string, boolean> = new Map<string, boolean>();
  private permCustomInputs: Map<string, string> = new Map<string, string>();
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
        } else if (blk.type === 'image' && blk.mediaUrl.length > 0) {
          this.ensureUrlSigned(blk.mediaUrl);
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

  private ensureUrlSigned(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (this.signedUrlMap.has(trimmed) || this.signingInFlight.has(trimmed)) {
      return;
    }
    const fastCached: string = this.api.peekCachedSignedUrl(trimmed);
    if (fastCached.length > 0) {
      this.signedUrlMap.set(trimmed, fastCached);
      return;
    }
    this.signingInFlight.set(trimmed, true);
    this.api.signMediaUrl(trimmed).then((res: ApiResult<string>) => {
      this.signingInFlight.delete(trimmed);
      if (this.isDisposed) {
        return;
      }
      if (res.ok && res.data !== null && res.data.length > 0) {
        this.signedUrlMap.set(trimmed, res.data);
        this.signedMediaTick += 1;
      } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        this.signedUrlMap.set(trimmed, trimmed);
        this.signedMediaTick += 1;
      }
    }).catch(() => {
      this.signingInFlight.delete(trimmed);
      if (this.isDisposed) {
        return;
      }
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        this.signedUrlMap.set(trimmed, trimmed);
        this.signedMediaTick += 1;
      }
    });
  }

  private handleSignedImageLoadError(rawUrl: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0 || this.imageErrorRetried.get(trimmed) === true) {
      return;
    }
    this.imageErrorRetried.set(trimmed, true);
    this.signedUrlMap.delete(trimmed);
    this.api.invalidateSignedUrl(trimmed);
    this.signedMediaTick += 1;
    this.ensureUrlSigned(trimmed);
  }

  private ensureMediaSigned(media: MediaAttachment[]): void {
    for (let i: number = 0; i < media.length; i++) {
      const att: MediaAttachment = media[i];
      if (!isImageAttachment(att)) {
        continue;
      }
      this.ensureUrlSigned(att.url);
    }
  }

  private openSignedMediaFile(rawUrl: string, filename: string, mediaKind: string): void {
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      promptAction.showToast({ message: '文件地址为空', duration: 1600 });
      return;
    }
    triggerLightTap();
    const isImage: boolean = mediaKind === 'image' || isImagePathOrExt(trimmed) || isImagePathOrExt(filename);
    const cachedSigned: string | undefined = this.signedUrlMap.get(trimmed);
    if (cachedSigned !== undefined && cachedSigned.length > 0) {
      if (isImage) {
        this.onPreviewImage(cachedSigned, filename);
      } else {
        this.launchSignedFileUrl(cachedSigned, filename);
      }
      return;
    }
    this.openingMediaUrl = trimmed;
    this.api.signMediaUrl(trimmed).then((res: ApiResult<string>) => {
      if (this.isDisposed) {
        return;
      }
      this.openingMediaUrl = '';
      if (res.ok && res.data !== null && res.data.length > 0) {
        this.signedUrlMap.set(trimmed, res.data);
        this.signedMediaTick += 1;
        if (isImage) {
          this.onPreviewImage(res.data, filename);
        } else {
          this.launchSignedFileUrl(res.data, filename);
        }
      } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        if (isImage) {
          this.onPreviewImage(trimmed, filename);
        } else {
          this.launchSignedFileUrl(trimmed, filename);
        }
      } else {
        promptAction.showToast({ message: '暂时无法打开该文件，请稍后重试', duration: 2000 });
      }
    }).catch(() => {
      if (this.isDisposed) {
        return;
      }
      this.openingMediaUrl = '';
      promptAction.showToast({ message: '获取文件预览链接失败，请检查网络', duration: 2000 });
    });
  }

  private launchSignedFileUrl(signedUrl: string, title: string): void {
    try {
      const want: Want = {
        action: 'ohos.want.action.viewData',
        entities: ['entity.system.browsable'],
        uri: signedUrl
      };
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      ctx.startAbility(want).catch(() => {
        this.onOpenExploreRoute(signedUrl, title.length > 0 ? title : '文件预览');
      });
    } catch (_err) {
      this.onOpenExploreRoute(signedUrl, title.length > 0 ? title : '文件预览');
    }
  }

  private getSignedImageUrl(rawUrl: string): string {
    if (this.signedMediaTick < 0) {
      return '';
    }
    const trimmed: string = rawUrl.trim();
    if (trimmed.length === 0) {
      return '';
    }
    const signed: string | undefined = this.signedUrlMap.get(trimmed);
    if (signed !== undefined && signed.length > 0) {
      return signed;
    }
    const fastCached: string = this.api.peekCachedSignedUrl(trimmed);
    if (fastCached.length > 0) {
      this.signedUrlMap.set(trimmed, fastCached);
      return fastCached;
    }
    return '';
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
    if (trimmed.startsWith('clarvy-media://')) {
      const mediaPath: string = trimmed.substring('clarvy-media://'.length).trim();
      const slashIdx: number = mediaPath.lastIndexOf('/');
      const name: string = slashIdx >= 0 ? mediaPath.substring(slashIdx + 1) : mediaPath;
      this.openSignedMediaFile(mediaPath, name, isImagePathOrExt(mediaPath) ? 'image' : 'file');
      return;
    }
    triggerLightTap();
    if (trimmed.startsWith('/')) {
      this.onOpenExploreRoute(trimmed, '网页详情');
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
      this.onOpenExploreRoute(rel.length > 0 && rel.startsWith('/') ? rel : '/', '网页详情');
      return;
    }
    const cancelBtn: promptAction.Button = { text: '取消', color: this.colors.muted };
    const openBtn: promptAction.Button = { text: '在浏览器打开', color: this.colors.accent };
    const opts: promptAction.ShowDialogOptions = {
      title: '即将离开从简',
      message: '将在系统浏览器中打开外部网页，是否继续？',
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

  private getInteractiveViewRoute(): string {
    const sid: string = this.activeSessionId.trim();
    if (sid.length > 0) {
      return '/s/' + sid;
    }
    return '/';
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

  private isStepDone(status: string): boolean {
    return status === 'done' || status === 'completed' || status === 'success';
  }

  private isStepRunning(status: string): boolean {
    return status === 'running' || status === 'active' || status === 'in_progress';
  }

  private getStepCircleBg(status: string): string {
    if (this.isStepDone(status)) {
      return this.colors.successSoft;
    }
    if (this.isStepRunning(status)) {
      return this.colors.accentSoft;
    }
    return this.colors.bg;
  }

  private getStepCircleFg(status: string): string {
    if (this.isStepDone(status)) {
      return this.colors.success;
    }
    if (this.isStepRunning(status)) {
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
    const b: MarkdownBlock | null = this.getBlock(blockIdxOrZero(idx));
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

  private getBlockMediaUrl(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaUrl : '';
  }

  private getBlockMediaAlt(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaAlt : '';
  }

  private getBlockMediaKind(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    return b !== null ? b.mediaKind : 'file';
  }

  private getBlockFilename(idx: number): string {
    const b: MarkdownBlock | null = this.getBlock(idx);
    if (b === null) {
      return '附件';
    }
    return b.filename.length > 0 ? b.filename : '附件';
  }

  private getCleanCopyText(): string {
    if (this.parsed.copyableMarkdown.trim().length > 0) {
      return this.parsed.copyableMarkdown.trim();
    }
    if (this.parsed.cleanedMarkdown.trim().length > 0) {
      return this.parsed.cleanedMarkdown.trim();
    }
    return this.itemMsg.text;
  }

  private isServiceRestartError(): boolean {
    return isServiceRestartCode(this.itemMsg.errorCode);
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
      return '正在思考…';
    }
    if (this.itemMsg.thinkingDurationMs > 0) {
      const sec: string = (this.itemMsg.thinkingDurationMs / 1000).toFixed(1);
      return '已深度思考（' + sec + ' 秒）';
    }
    return '思考过程';
  }

  private hasAnyRunningTool(): boolean {
    for (let i: number = 0; i < this.itemMsg.tools.length; i++) {
      if (this.itemMsg.tools[i].running) {
        return true;
      }
    }
    return false;
  }

  private getMergedToolsHeadline(): string {
    const tools: ToolItem[] = this.itemMsg.tools;
    if (tools.length === 0) {
      return '';
    }
    if (this.hasAnyRunningTool()) {
      for (let i: number = tools.length - 1; i >= 0; i--) {
        if (tools[i].running) {
          const action: string = humanizeToolActionLabel(tools[i].toolName, tools[i].summary);
          if (action.length > 0 && action !== '辅助处理') {
            return '正在' + action + '…';
          }
        }
      }
      return '正在处理你的请求…';
    }

    const uniqueNames: string[] = [];
    for (let i: number = 0; i < tools.length; i++) {
      const label: string = humanizeToolActionLabel(tools[i].toolName, tools[i].summary);
      let exists: boolean = false;
      for (let j: number = 0; j < uniqueNames.length; j++) {
        if (uniqueNames[j] === label) {
          exists = true;
          break;
        }
      }
      if (!exists) {
        uniqueNames.push(label);
      }
    }
    if (uniqueNames.length === 0) {
      return '已完成辅助处理';
    }
    if (uniqueNames.length <= 3) {
      return '已完成 · ' + uniqueNames.join('、');
    }
    return '已完成 · ' + uniqueNames[0] + '、' + uniqueNames[1] + '、' + uniqueNames[2] + '等';
  }

  private getToolStepLabel(t: ToolItem): string {
    return humanizeToolActionLabel(t.toolName, t.summary);
  }

  private getToolStepStatus(t: ToolItem): string {
    return humanizeToolStatus(t.running, t.isError);
  }

  private getToolItemKey(tool: ToolItem, idx: number): string {
    const bid: string = tool.blockId.length > 0 ? tool.blockId : idx.toString();
    return this.msgKey + '_t_' + bid + '_' + (tool.running ? '1' : '0') + '_' + (tool.isError ? 'e' : 'o');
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
    if (!multi) {
      const otherKey: string = this.getPermOtherKey(requestId, question);
      const nextOther: string[] = [];
      for (let k: number = 0; k < this.permOtherOpenKeys.length; k++) {
        if (this.permOtherOpenKeys[k] !== otherKey) {
          nextOther.push(this.permOtherOpenKeys[k]);
        }
      }
      if (nextOther.length !== this.permOtherOpenKeys.length) {
        this.permOtherOpenKeys = nextOther;
      }
    }
  }

  private getPermOtherKey(requestId: string, question: string): string {
    return requestId + '||' + question;
  }

  private isPermOtherOpen(requestId: string, question: string): boolean {
    const key: string = this.getPermOtherKey(requestId, question);
    for (let i: number = 0; i < this.permOtherOpenKeys.length; i++) {
      if (this.permOtherOpenKeys[i] === key) {
        return true;
      }
    }
    return false;
  }

  private togglePermOther(requestId: string, question: string, multi: boolean): void {
    triggerLightTap();
    const key: string = this.getPermOtherKey(requestId, question);
    const next: string[] = [];
    let existed: boolean = false;
    for (let i: number = 0; i < this.permOtherOpenKeys.length; i++) {
      if (this.permOtherOpenKeys[i] === key) {
        existed = true;
      } else {
        next.push(this.permOtherOpenKeys[i]);
      }
    }
    if (!existed) {
      next.push(key);
      if (!multi) {
        const prefix: string = requestId + '||' + question + '||';
        const pruned: string[] = [];
        for (let j: number = 0; j < this.permAnswerKeys.length; j++) {
          if (this.permAnswerKeys[j].indexOf(prefix) !== 0) {
            pruned.push(this.permAnswerKeys[j]);
          }
        }
        this.permAnswerKeys = pruned;
      }
    }
    this.permOtherOpenKeys = next;
  }

  private getPermCustomText(requestId: string, question: string): string {
    if (this.permCustomTick < 0) {
      return '';
    }
    const key: string = this.getPermOtherKey(requestId, question);
    const val: string | undefined = this.permCustomInputs.get(key);
    return val !== undefined ? val : '';
  }

  private setPermCustomText(requestId: string, question: string, value: string): void {
    const key: string = this.getPermOtherKey(requestId, question);
    this.permCustomInputs.set(key, value);
    this.permCustomTick += 1;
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
      const customVal: string = this.getPermCustomText(perm.requestId, q.question).trim();
      if (customVal.length > 0 && this.isPermOtherOpen(perm.requestId, q.question)) {
        chosen.push(customVal);
      }
      if (chosen.length > 0) {
        map.set(q.question, chosen.join(', '));
      }
    }
    return map;
  }

  @Builder
  ChoiceIndicatorBuilder(selected: boolean, multi: boolean) {
    Stack({ alignContent: Alignment.Center }) {
      if (multi) {
        Column()
          .width(18)
          .height(18)
          .borderRadius(5)
          .backgroundColor(selected ? this.colors.accent : Color.Transparent)
          .border({ width: 1.5, color: selected ? this.colors.accent : this.colors.borderControl })
        if (selected) {
          Image($r('app.media.ic_nav_check'))
            .width(12)
            .height(12)
            .fillColor('#FFFFFF')
        }
      } else {
        Circle()
          .width(18)
          .height(18)
          .fill(Color.Transparent)
          .stroke(selected ? this.colors.accent : this.colors.borderControl)
          .strokeWidth(1.5)
        if (selected) {
          Circle()
            .width(9)
            .height(9)
            .fill(this.colors.accent)
        }
      }
    }
    .width(18)
    .height(18)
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
                  .onError(() => {
                    this.handleSignedImageLoadError(att.url);
                  })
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
                  Text(att.filename.length > 0 ? att.filename : '加载图片…')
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
            Row({ space: 8 }) {
              Stack({ alignContent: Alignment.Center }) {
                Image($r('app.media.ic_nav_file'))
                  .width(15)
                  .height(15)
                  .fillColor(this.colors.accent)
              }
              .width(28)
              .height(28)
              .borderRadius(7)
              .backgroundColor(this.colors.accentSoft)

              Column({ space: 1 }) {
                Text(att.filename.length > 0 ? att.filename : '附件')
                  .fontSize(12.5)
                  .fontColor(this.colors.fg)
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .constraintSize({ maxWidth: 160 })
                Text(formatFileSize(att.size).length > 0 ? formatFileSize(att.size) + ' · 点击打开' : '点击打开或下载')
                  .fontSize(10.5)
                  .fontColor(this.colors.faint)
              }
              .alignItems(HorizontalAlign.Start)

              if (this.openingMediaUrl === att.url.trim()) {
                LoadingProgress()
                  .width(14)
                  .height(14)
                  .color(this.colors.accent)
              } else {
                Image($r('app.media.ic_nav_external'))
                  .width(13)
                  .height(13)
                  .fillColor(this.colors.faint)
              }
            }
            .padding({ left: 8, right: 10, top: 6, bottom: 6 })
            .backgroundColor(this.colors.surface)
            .borderRadius(10)
            .border({ width: 1, color: this.colors.border })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.openSignedMediaFile(att.url, att.filename, att.kind);
            })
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
                if (this.isStepDone(st.status)) {
                  Image($r('app.media.ic_nav_check'))
                    .width(12)
                    .height(12)
                    .fillColor(this.colors.success)
                } else if (this.isStepRunning(st.status)) {
                  Circle()
                    .width(7)
                    .height(7)
                    .fill(this.colors.accent)
                } else {
                  Text((stIdx + 1).toString())
                    .fontSize(11)
                    .fontWeight(FontWeight.Bold)
                    .fontColor(this.getStepCircleFg(st.status))
                }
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
        Row({ space: 10 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_compass'))
              .width(18)
              .height(18)
              .fillColor(this.colors.accent)
          }
          .width(34)
          .height(34)
          .borderRadius(10)
          .backgroundColor(this.colors.accentSoft)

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

        Row({ space: 4 }) {
          Text('前往查看')
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.accent)
          Image($r('app.media.ic_nav_chevron_right'))
            .width(14)
            .height(14)
            .fillColor(this.colors.accent)
        }
        .width('100%')
        .height(38)
        .justifyContent(FlexAlign.Center)
        .alignItems(VerticalAlign.Center)
        .backgroundColor(this.colors.accentSoft)
        .borderRadius(9)
        .onClick(() => {
          triggerLightTap();
          this.onOpenExploreRoute(
            this.getInteractiveViewRoute(),
            this.getUiCard(blockIdx).title.length > 0 ? this.getUiCard(blockIdx).title : '交互视图'
          );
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
        .gesture(
          LongPressGesture({ repeat: false, duration: 450 })
            .onAction(() => {
              triggerConfirmTap();
              this.onOpenMessageMenu(this.itemMsg, this.itemMsg.text);
            })
        )
      }

      if (this.itemMsg.status === 'sending') {
        Text('发送中…')
          .fontSize(11)
          .fontColor(this.colors.faint)
          .padding({ right: 4 })
      } else if (this.itemMsg.status === 'error') {
        Text('发送失败 · 点击重发')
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
      Row({ space: 7 }) {
        if (this.itemMsg.streaming && this.itemMsg.text.trim().length === 0) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else {
          Image($r('app.media.ic_nav_spark'))
            .width(14)
            .height(14)
            .fillColor(this.colors.muted)
        }

        Text(this.getThinkingHeaderTitle())
          .fontSize(12.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.muted)
          .layoutWeight(1)

        Image(this.isThinkingExpanded()
          ? $r('app.media.ic_nav_chevron_down')
          : $r('app.media.ic_nav_chevron_right'))
          .width(14)
          .height(14)
          .fillColor(this.colors.faint)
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
            .lineHeight(20)
            .width('100%')
        }
        .width('100%')
        .padding({ left: 10, top: 2, bottom: 2 })
        .border({ width: { left: 2 }, color: this.colors.borderStrong })
      }
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 9, bottom: 9 })
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 0.5, color: this.colors.border })
  }

  @Builder
  ToolsSummaryCapsuleBuilder() {
    // Minimal consumer tool summary: single soft capsule, expanding only to natural Chinese steps (zero raw JSON/stdout/code blocks)
    Column({ space: 0 }) {
      Row({ space: 8 }) {
        if (this.hasAnyRunningTool()) {
          LoadingProgress()
            .width(14)
            .height(14)
            .color(this.colors.accent)
        } else {
          Image($r('app.media.ic_nav_check'))
            .width(14)
            .height(14)
            .fillColor(this.colors.muted)
        }

        Text(this.getMergedToolsHeadline())
          .fontSize(12.5)
          .fontColor(this.colors.muted)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)

        Image(this.toolsExpanded
          ? $r('app.media.ic_nav_chevron_down')
          : $r('app.media.ic_nav_chevron_right'))
          .width(14)
          .height(14)
          .fillColor(this.colors.faint)
      }
      .width('100%')
      .constraintSize({ minHeight: 36 })
      .padding({ left: 12, right: 10, top: 6, bottom: 6 })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        triggerLightTap();
        this.toolsExpanded = !this.toolsExpanded;
      })

      if (this.toolsExpanded) {
        Column({ space: 8 }) {
          ForEach(this.itemMsg.tools, (tool: ToolItem) => {
            Row({ space: 8 }) {
              if (tool.running) {
                LoadingProgress()
                  .width(12)
                  .height(12)
                  .color(this.colors.accent)
              } else if (tool.isError) {
                Circle()
                  .width(6)
                  .height(6)
                  .fill(this.colors.faint)
                  .margin({ left: 3, right: 3 })
              } else {
                Image($r('app.media.ic_nav_check'))
                  .width(12)
                  .height(12)
                  .fillColor(this.colors.muted)
              }

              Text(this.getToolStepLabel(tool))
                .fontSize(12.5)
                .fontColor(this.colors.fg)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)

              Text(this.getToolStepStatus(tool))
                .fontSize(11.5)
                .fontColor(this.colors.faint)
            }
            .width('100%')
            .alignItems(VerticalAlign.Center)
          }, (tool: ToolItem, idx: number) => this.getToolItemKey(tool, idx))
        }
        .width('100%')
        .padding({ left: 12, right: 12, top: 8, bottom: 10 })
        .border({ width: { top: 0.5 }, color: this.colors.border })
      }
    }
    .width('100%')
    .backgroundColor(this.colors.surface)
    .borderRadius(12)
    .border({ width: 0.5, color: this.colors.border })
  }

  @Builder
  MarkdownBlockByIndexBuilder(blockIdx: number) {
    if (this.isBlockUiCard(blockIdx)) {
      this.UiCardBlockBuilder(blockIdx)
    } else if (this.getBlockType(blockIdx) === 'image') {
      Column({ space: 6 }) {
        Stack({ alignContent: Alignment.Center }) {
          if (this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)).length > 0) {
            Image(this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)))
              .width('100%')
              .constraintSize({ minHeight: 120, maxHeight: 280 })
              .objectFit(ImageFit.Cover)
              .borderRadius(12)
              .onError(() => {
                this.handleSignedImageLoadError(this.getBlockMediaUrl(blockIdx));
              })
              .onClick(() => {
                triggerLightTap();
                this.onPreviewImage(
                  this.getSignedImageUrl(this.getBlockMediaUrl(blockIdx)),
                  this.getBlockMediaAlt(blockIdx).length > 0
                    ? this.getBlockMediaAlt(blockIdx)
                    : this.getBlockFilename(blockIdx)
                );
              })
          } else {
            Column({ space: 6 }) {
              LoadingProgress()
                .width(20)
                .height(20)
                .color(this.colors.accent)
              Text(this.getBlockFilename(blockIdx))
                .fontSize(12)
                .fontColor(this.colors.faint)
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .constraintSize({ maxWidth: 200 })
            }
            .width('100%')
            .height(140)
            .justifyContent(FlexAlign.Center)
            .alignItems(HorizontalAlign.Center)
            .backgroundColor(this.colors.surface)
            .onClick(() => {
              this.openSignedMediaFile(
                this.getBlockMediaUrl(blockIdx),
                this.getBlockFilename(blockIdx),
                'image'
              );
            })
          }
        }
        .width('100%')
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
        .clip(true)

        if (this.getBlockMediaAlt(blockIdx).length > 0) {
          Text(this.getBlockMediaAlt(blockIdx))
            .fontSize(12)
            .fontColor(this.colors.faint)
            .width('100%')
        }
      }
      .width('100%')
    } else if (this.getBlockType(blockIdx) === 'file_card') {
      Row({ space: 12 }) {
        Column() {
          Text(getFileTypeBadge(this.getBlockFilename(blockIdx), this.getBlockMediaKind(blockIdx)))
            .fontSize(10.5)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.colors.accent)
        }
        .width(42)
        .height(42)
        .borderRadius(11)
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor(this.colors.accentSoft)

        Column({ space: 2 }) {
          Text(this.getBlockFilename(blockIdx))
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(this.openingMediaUrl === this.getBlockMediaUrl(blockIdx).trim()
            ? '正在获取预览链接…'
            : '点击查看或下载文件')
            .fontSize(11.5)
            .fontColor(this.colors.faint)
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)

        if (this.openingMediaUrl === this.getBlockMediaUrl(blockIdx).trim()) {
          LoadingProgress()
            .width(16)
            .height(16)
            .color(this.colors.accent)
        } else {
          Image($r('app.media.ic_nav_external'))
            .width(16)
            .height(16)
            .fillColor(this.colors.muted)
        }
      }
      .width('100%')
      .padding({ left: 12, right: 12, top: 10, bottom: 10 })
      .backgroundColor(this.colors.surface)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.openSignedMediaFile(
          this.getBlockMediaUrl(blockIdx),
          this.getBlockFilename(blockIdx),
          this.getBlockMediaKind(blockIdx)
        );
      })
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
          Row({ space: 4 }) {
            Image(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
              ? $r('app.media.ic_nav_check')
              : $r('app.media.ic_nav_copy'))
              .width(12)
              .height(12)
              .fillColor(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
                ? this.colors.success
                : this.colors.muted)
            Text(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString() ? '已复制' : '复制')
              .fontSize(11.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
                ? this.colors.success
                : this.colors.muted)
          }
          .padding({ left: 8, right: 8, top: 4, bottom: 4 })
          .borderRadius(6)
          .backgroundColor(this.copiedBlockKey === this.msgKey + '_code_' + blockIdx.toString()
            ? this.colors.successSoft
            : Color.Transparent)
          .alignItems(VerticalAlign.Center)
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
            this.ChoiceIndicatorBuilder(
              this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label),
              group.multi
            )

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
          .borderRadius(9)
          .backgroundColor(this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
            ? this.colors.accentSoft
            : this.colors.bg)
          .border({
            width: 1,
            color: this.isOptionSelected(this.getOptionGroupKey(groupIdx), opt.label)
              ? this.colors.accent
              : this.colors.border
          })
          .alignItems(VerticalAlign.Center)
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
              .fontColor(this.colors.warning)
              .padding({ left: 7, right: 7, top: 2, bottom: 2 })
              .borderRadius(4)
              .backgroundColor(this.colors.warningSoft)
          }
          Blank()
          if (perm.settled) {
            Text(perm.behavior === 'allow' ? '已同意' : '已拒绝')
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
                  Row({ space: 10 }) {
                    this.ChoiceIndicatorBuilder(
                      this.isPermAnswerSelected(perm.requestId, q.question, opt.label),
                      q.multi
                    )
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
                  .borderRadius(9)
                  .backgroundColor(this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                    ? this.colors.accentSoft
                    : this.colors.bg)
                  .border({
                    width: 1,
                    color: this.isPermAnswerSelected(perm.requestId, q.question, opt.label)
                      ? this.colors.accent
                      : this.colors.border
                  })
                  .alignItems(VerticalAlign.Center)
                  .onClick(() => {
                    if (!perm.settled) {
                      this.togglePermAnswer(perm.requestId, q.question, q.multi, opt.label);
                    }
                  })
                }, (opt: OptionItem, optIdx: number) => perm.requestId + '_qo_' + qIdx.toString() + '_' + optIdx.toString())

                // Custom "Other" input option for AskUserQuestion
                Row({ space: 10 }) {
                  this.ChoiceIndicatorBuilder(
                    this.isPermOtherOpen(perm.requestId, q.question),
                    q.multi
                  )
                  Text('其他（自定义输入）')
                    .fontSize(13.5)
                    .fontColor(this.colors.fg)
                    .layoutWeight(1)
                }
                .width('100%')
                .constraintSize({ minHeight: 40 })
                .padding({ left: 10, right: 10, top: 7, bottom: 7 })
                .borderRadius(9)
                .backgroundColor(this.isPermOtherOpen(perm.requestId, q.question)
                  ? this.colors.accentSoft
                  : this.colors.bg)
                .border({
                  width: 1,
                  color: this.isPermOtherOpen(perm.requestId, q.question)
                    ? this.colors.accent
                    : this.colors.border
                })
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  if (!perm.settled) {
                    this.togglePermOther(perm.requestId, q.question, q.multi);
                  }
                })

                if (this.isPermOtherOpen(perm.requestId, q.question) && !perm.settled) {
                  TextInput({
                    text: this.getPermCustomText(perm.requestId, q.question),
                    placeholder: '请输入自定义回答…'
                  })
                    .width('100%')
                    .height(42)
                    .fontSize(13.5)
                    .fontColor(this.colors.fg)
                    .placeholderColor(this.colors.faint)
                    .caretColor(this.colors.accent)
                    .backgroundColor(this.colors.bg)
                    .borderRadius(9)
                    .border({ width: 1, color: this.colors.borderStrong })
                    .padding({ left: 12, right: 12 })
                    .onChange((val: string) => {
                      this.setPermCustomText(perm.requestId, q.question, val);
                    })
                }
              }
              .width('100%')
            }, (q: OptionGroup, qIdx: number) => perm.requestId + '_q_' + qIdx.toString())
          }
          .width('100%')
        } else {
          // Natural human Chinese summary only — never dump raw JSON parameters
          Text(humanizePermissionSummary(perm.toolName, perm.inputPreview))
            .fontSize(13.5)
            .fontColor(this.colors.muted)
            .lineHeight(20)
            .width('100%')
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

            Text(perm.isAskUserQuestion ? '提交回答' : '同意')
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
        this.ToolsSummaryCapsuleBuilder()
      }

      if (this.itemMsg.media.length > 0) {
        this.MediaAttachmentsBuilder(false)
      }

      if (this.parsed.blocks.length > 0) {
        Column({ space: 10 }) {
          ForEach(this.parsed.blocks, (block: MarkdownBlock, blockIdx: number) => {
            this.MarkdownBlockByIndexBuilder(blockIdx)
          }, (block: MarkdownBlock, blockIdx: number) => this.msgKey + '_b_' + blockIdx.toString() + '_' + block.type + '_' + block.uiType + '_' + block.mediaUrl)
        }
        .width('100%')
      } else if (this.itemMsg.streaming && this.itemMsg.thinkingText.trim().length === 0 && this.itemMsg.tools.length === 0) {
        Row({ space: 8 }) {
          LoadingProgress()
            .width(15)
            .height(15)
            .color(this.colors.accent)
          Text('正在组织回复…')
            .fontSize(13.5)
            .fontColor(this.colors.faint)
        }
        .padding({ top: 4, bottom: 4 })
      }

      if (this.itemMsg.errorCode.length > 0 || this.itemMsg.errorMessage.length > 0) {
        if (this.isServiceRestartError()) {
          Column({ space: 8 }) {
            Column({ space: 4 }) {
              Text(this.itemMsg.errorTitle.length > 0 ? this.itemMsg.errorTitle : '服务刚刚完成更新')
                .fontSize(13.5)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.colors.warning)
              Text(this.getFriendlyErrorBody().length > 0
                ? this.getFriendlyErrorBody()
                : '回复已暂停在断点，点击下方按钮可从断点继续。')
                .fontSize(12.5)
                .fontColor(this.colors.muted)
                .lineHeight(18)
            }
            .width('100%')
            .alignItems(HorizontalAlign.Start)

            if (!this.chatStreaming) {
              Row() {
                Text('从断点继续')
                  .fontSize(12.5)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(this.colors.warning)
                  .padding({ left: 12, right: 12, top: 6, bottom: 6 })
                  .backgroundColor(this.colors.surface)
                  .borderRadius(8)
                  .border({ width: 1, color: this.colors.warning })
                  .onClick(() => {
                    triggerConfirmTap();
                    this.onSendMessage('继续', []);
                  })
              }
              .width('100%')
            }
          }
          .width('100%')
          .alignItems(HorizontalAlign.Start)
          .padding(12)
          .backgroundColor(this.colors.warningSoft)
          .borderRadius(10)
          .border({ width: 1, color: this.colors.warning })
        } else {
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
        Row({ space: 8 }) {
          if (this.itemMsg.text.trim().length > 0) {
            Row({ space: 4 }) {
              Image(this.copiedBlockKey === this.msgKey + '_full'
                ? $r('app.media.ic_nav_check')
                : $r('app.media.ic_nav_copy'))
                .width(13)
                .height(13)
                .fillColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.success : this.colors.faint)
              Text(this.copiedBlockKey === this.msgKey + '_full' ? '已复制' : '复制全文')
                .fontSize(12)
                .fontColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.success : this.colors.faint)
            }
            .padding({ left: 9, right: 9, top: 5, bottom: 5 })
            .borderRadius(7)
            .backgroundColor(this.copiedBlockKey === this.msgKey + '_full' ? this.colors.successSoft : this.colors.surface)
            .border({ width: 0.5, color: this.colors.border })
            .alignItems(VerticalAlign.Center)
            .onClick(() => {
              this.copyTextToPasteboard(this.msgKey + '_full', this.getCleanCopyText());
            })
          }

          if (this.isLastAssistantMessage() && !this.chatStreaming) {
            Row({ space: 4 }) {
              Image($r('app.media.ic_nav_refresh'))
                .width(13)
                .height(13)
                .fillColor(this.colors.muted)
              Text('重新生成')
                .fontSize(12)
                .fontColor(this.colors.muted)
            }
            .padding({ left: 9, right: 9, top: 5, bottom: 5 })
            .borderRadius(7)
            .backgroundColor(this.colors.surface)
            .border({ width: 0.5, color: this.colors.border })
            .alignItems(VerticalAlign.Center)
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
    .gesture(
      LongPressGesture({ repeat: false, duration: 450 })
        .onAction(() => {
          if (!this.itemMsg.streaming) {
            triggerConfirmTap();
            this.onOpenMessageMenu(this.itemMsg, this.getCleanCopyText());
          }
        })
    )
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

function blockIdxOrZero(idx: number): number {
  return idx >= 0 ? idx : 0;
}

function stableKeyOfMessage(m: ChatMessage): string {
  return m.localKey.length > 0 ? m.localKey : m.id;
}

class ChatMessageDataSource implements IDataSource {
  private items: ChatMessage[] = [];
  private listeners: DataChangeListener[] = [];

  totalCount(): number {
    return this.items.length;
  }

  getData(index: number): ChatMessage {
    return this.items[index];
  }

  registerDataChangeListener(listener: DataChangeListener): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] === listener) {
        return;
      }
    }
    this.listeners.push(listener);
  }

  unregisterDataChangeListener(listener: DataChangeListener): void {
    const next: DataChangeListener[] = [];
    for (let i: number = 0; i < this.listeners.length; i++) {
      if (this.listeners[i] !== listener) {
        next.push(this.listeners[i]);
      }
    }
    this.listeners = next;
  }

  private notifyReload(): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataReloaded();
    }
  }

  private notifyAdd(index: number): void {
    for (let i: number = 0; i < this.listeners.length; i++) {
      this.listeners[i].onDataAdd(index);
    }
  }

  sync(nextList: ChatMessage[], changedKey: string, switchedSession: boolean): void {
    if (nextList.length === 0) {
      if (this.items.length > 0) {
        this.items = [];
        this.notifyReload();
      }
      return;
    }

    // Fast path 1: in-place streaming update of an existing message (ChatMessageItem updates via clarvy_msg_signal)
    if (!switchedSession && this.items.length === nextList.length && changedKey.length > 0 && changedKey !== '*') {
      let keysMatch: boolean = true;
      for (let i: number = 0; i < nextList.length; i++) {
        if (stableKeyOfMessage(this.items[i]) !== stableKeyOfMessage(nextList[i])) {
          keysMatch = false;
          break;
        }
      }
      if (keysMatch) {
        this.items = nextList.slice();
        return;
      }
    }

    // Fast path 2: appended 1 new item at tail
    if (!switchedSession && nextList.length === this.items.length + 1) {
      let prefixMatch: boolean = true;
      for (let i: number = 0; i < this.items.length; i++) {
        if (stableKeyOfMessage(this.items[i]) !== stableKeyOfMessage(nextList[i])) {
          prefixMatch = false;
          break;
        }
      }
      if (prefixMatch) {
        this.items = nextList.slice();
        this.notifyAdd(this.items.length - 1);
        return;
      }
    }

    this.items = nextList.slice();
    this.notifyReload();
  }
}

@Component
struct ChatComposerBar {
  @Prop colors: ThemeColors = resolveThemeColors('light', false);
  @Prop bottomInsetVp: number = 0;
  @Prop streaming: boolean = false;
  @Prop deepThinkingEnabled: boolean = false;
  @Prop pendingMedia: MediaAttachment[] = [];
  @Prop externalDraftText: string = '';
  @Prop @Watch('onExternalDraftTick') externalDraftTick: number = 0;

  onOpenAttach: () => void = () => {};
  onToggleDeepThinking: () => void = () => {};
  onRemovePendingMedia: (idx: number) => void = () => {};
  onSubmitDraft: (text: string) => void = () => {};
  onStopGeneration: () => void = () => {};

  @State draftText: string = '';

  onExternalDraftTick(): void {
    if (this.externalDraftTick > 0) {
      this.draftText = this.externalDraftText;
    }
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
    const textToSend: string = this.draftText.trim();
    this.draftText = '';
    this.onSubmitDraft(textToSend);
  }

  build() {
    Column() {
      Column({ space: 4 }) {
        if (this.pendingMedia.length > 0) {
          Scroll() {
            Row({ space: 8 }) {
              ForEach(this.pendingMedia, (att: MediaAttachment, idx: number) => {
                Row({ space: 6 }) {
                  Image(isImageAttachment(att)
                    ? $r('app.media.ic_nav_image')
                    : $r('app.media.ic_nav_file'))
                    .width(13)
                    .height(13)
                    .fillColor(this.colors.accent)
                  Text(att.filename.length > 0 ? att.filename : '附件')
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
                      this.onRemovePendingMedia(idx);
                    })
                }
                .padding({ left: 9, right: 8, top: 5, bottom: 5 })
                .backgroundColor(this.colors.bg)
                .borderRadius(8)
                .border({ width: 1, color: this.colors.border })
                .alignItems(VerticalAlign.Center)
              }, (att: MediaAttachment, idx: number) => 'pm_' + idx.toString() + '_' + att.filename + '_' + att.url)
            }
            .padding({ left: 12, right: 12, top: 10, bottom: 2 })
          }
          .width('100%')
          .scrollable(ScrollDirection.Horizontal)
          .scrollBar(BarState.Off)
        }

        TextArea({ text: this.draftText, placeholder: '给从简发消息…' })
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
          // Left: Attachment + button (opens 2-option sheet)
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_plus'))
              .width(18)
              .height(18)
              .fillColor(this.colors.muted)
          }
          .width(34)
          .height(34)
          .borderRadius(999)
          .backgroundColor(this.colors.hover)
          .onClick(() => {
            this.onOpenAttach();
          })

          Blank()

          // Right: Single Deep Thinking toggle capsule (on = 'high', off = '')
          Row({ space: 5 }) {
            Image($r('app.media.ic_nav_spark'))
              .width(14)
              .height(14)
              .fillColor(this.deepThinkingEnabled ? this.colors.accent : this.colors.muted)
            Text('深度思考')
              .fontSize(12.5)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.deepThinkingEnabled ? this.colors.accent : this.colors.muted)
          }
          .height(32)
          .padding({ left: 11, right: 12 })
          .borderRadius(999)
          .backgroundColor(this.deepThinkingEnabled ? this.colors.accentSoft : this.colors.hover)
          .border({
            width: 1,
            color: this.deepThinkingEnabled ? this.colors.accent : Color.Transparent
          })
          .alignItems(VerticalAlign.Center)
          .onClick(() => {
            this.onToggleDeepThinking();
          })

          // Far right: Circular Send / Stop button
          Stack({ alignContent: Alignment.Center }) {
            if (this.streaming) {
              Image($r('app.media.ic_nav_stop'))
                .width(15)
                .height(15)
                .fillColor(this.colors.primaryFg)
            } else {
              Image($r('app.media.ic_nav_send'))
                .width(17)
                .height(17)
                .fillColor(this.canSendNow() ? this.colors.primaryFg : this.colors.faint)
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
      .borderRadius(18)
      .border({ width: 1, color: this.colors.borderStrong })
      .shadow({
        radius: 14,
        color: this.colors.shadowPop,
        offsetX: 0,
        offsetY: 3
      })
    }
    .width('100%')
    .padding({ left: 12, right: 12, bottom: this.bottomInsetVp + 10 })
  }
}

@Component
export struct ChatView {
  api: ClarvyApiClient = getSharedApiClient();
  @Prop @Watch('onColorsChanged') colors: ThemeColors = resolveThemeColors('light', false);
  @Prop @Watch('onActiveSessionChanged') activeSessionId: string = '';
  @Prop bottomInsetVp: number = 0;
  @Link messages: ChatMessage[];
  @Prop @Watch('onMessageTickUpdated') messageTick: number = 0;
  @Prop changedMsgId: string = '';
  @Prop @Watch('onStreamingChanged') streaming: boolean = false;
  @Prop turnStatus: string = '';
  @Prop turnDetail: string = '';
  @Link models: ModelInfo[];
  @Prop selectedModelId: string = '';
  @Prop selectedEffort: string = '';
  @Prop @Watch('onExternalModelPickerTrigger') modelPickerTick: number = 0;

  onSendMessage: (text: string, media: MediaAttachment[]) => void = () => {};
  onStopGeneration: () => void = () => {};
  onSelectModel: (modelId: string, effort: string) => void = () => {};
  onRetryUserMessage: (msg: ChatMessage) => void = () => {};
  onRegenerateMessage: (msg: ChatMessage) => void = () => {};
  onOpenExploreRoute: (path: string, title: string) => void = () => {};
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
  @Provide('clarvy_active_session_id') providedSessionId: string = '';

  @State draftFillText: string = '';
  @State draftFillTick: number = 0;
  @State pendingMedia: MediaAttachment[] = [];
  @State nextSuggestions: string[] = [];
  @State isAtBottom: boolean = true;

  @State activeSheet: string = ''; // '' | 'model' | 'attach' | 'msg_menu'
  @State sheetVisible: boolean = false;
  @State attachUploading: boolean = false;
  @State menuTargetMsg: ChatMessage | null = null;
  @State menuCleanText: string = '';

  @State previewImageUrl: string = '';
  @State previewImageTitle: string = '';
  @State previewScale: number = 1.0;
  @State previewOffsetX: number = 0;
  @State previewOffsetY: number = 0;

  private listScroller: Scroller = new Scroller();
  private messageDataSource: ChatMessageDataSource = new ChatMessageDataSource();
  private quickPrompts: QuickPromptCard[] = createQuickPrompts();
  private scrollTimer: number = -1;
  private userScrolledUp: boolean = false;
  private prevFirstMsgKey: string = '';
  private messageMap: Map<string, ChatMessage> = new Map<string, ChatMessage>();
  private previewPinchBase: number = 1.0;
  private previewPanStartX: number = 0;
  private previewPanStartY: number = 0;

  aboutToAppear(): void {
    this.providedColors = this.colors;
    this.chatStreaming = this.streaming;
    this.providedSessionId = this.activeSessionId;
    this.rebuildMessageIndex();
    this.messageDataSource.sync(this.messages, '*', true);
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

  onActiveSessionChanged(): void {
    this.providedSessionId = this.activeSessionId;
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
      this.messageDataSource.sync([], '*', true);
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
    this.messageDataSource.sync(this.messages, targetKey, switchedSession);
    this.msgSignal = targetKey + '|' + this.messageTick.toString();

    if (switchedSession) {
      this.userScrolledUp = false;
      this.isAtBottom = true;
    }

    this.refreshNextSuggestions();
    if (this.isAtBottom && !this.userScrolledUp) {
      this.scheduleScrollToBottom();
    }
  }

  private cancelPendingAutoScroll(): void {
    if (this.scrollTimer !== -1) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = -1;
    }
  }

  private scheduleScrollToBottom(): void {
    this.cancelPendingAutoScroll();
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = -1;
      if (this.isAtBottom && !this.userScrolledUp && this.messages.length > 0) {
        this.listScroller.scrollEdge(Edge.Bottom);
      }
    }, 45);
  }

  private handleListScrollIndex(_start: number, end: number): void {
    if (this.messages.length === 0) {
      this.userScrolledUp = false;
      this.isAtBottom = true;
      return;
    }
    if (end < this.messages.length - 1) {
      this.isAtBottom = false;
    } else if (!this.userScrolledUp) {
      this.isAtBottom = true;
    }
  }

  private handleListWillScroll(scrollOffset: number, scrollState: ScrollState): void {
    if ((scrollState === ScrollState.Scroll || scrollState === ScrollState.Fling) && scrollOffset < -2) {
      this.userScrolledUp = true;
      if (this.isAtBottom) {
        this.isAtBottom = false;
      }
      this.cancelPendingAutoScroll();
    }
  }

  private scrollToBottomNow(): void {
    triggerLightTap();
    this.userScrolledUp = false;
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
    if (this.modelPickerTick > 0) {
      this.openModelPicker();
    }
  }

  private openModelPicker(): void {
    triggerLightTap();
    this.activeSheet = 'model';
    this.sheetVisible = true;
  }

  private openAttachSheet(): void {
    triggerLightTap();
    this.activeSheet = 'attach';
    this.sheetVisible = true;
  }

  private openMessageMenu(msg: ChatMessage, cleanText: string): void {
    this.menuTargetMsg = msg;
    this.menuCleanText = cleanText;
    this.activeSheet = 'msg_menu';
    this.sheetVisible = true;
  }

  private closeActiveSheet(): void {
    this.sheetVisible = false;
    this.activeSheet = '';
    this.menuTargetMsg = null;
    this.menuCleanText = '';
  }

  private copyMenuCleanText(): void {
    const textToCopy: string = this.menuCleanText.trim();
    if (textToCopy.length === 0) {
      promptAction.showToast({ message: '没有可复制的文本内容', duration: 1500 });
      this.closeActiveSheet();
      return;
    }
    triggerConfirmTap();
    try {
      const data: pasteboard.PasteData = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, textToCopy);
      const sysPasteboard: pasteboard.SystemPasteboard = pasteboard.getSystemPasteboard();
      sysPasteboard.setDataSync(data);
      promptAction.showToast({ message: '已复制干净正文', duration: 1500 });
    } catch (_err) {
      promptAction.showToast({ message: '复制失败', duration: 1500 });
    }
    this.closeActiveSheet();
  }

  private resendMenuMessage(): void {
    const target: ChatMessage | null = this.menuTargetMsg;
    this.closeActiveSheet();
    if (target === null || this.streaming) {
      return;
    }
    triggerConfirmTap();
    if (target.role === 'user') {
      if (target.status === 'error') {
        this.onRetryUserMessage(target);
      } else {
        const mediaCopy: MediaAttachment[] = [];
        for (let i: number = 0; i < target.media.length; i++) {
          mediaCopy.push(target.media[i].clone());
        }
        this.isAtBottom = true;
        this.onSendMessage(target.text, mediaCopy);
      }
    } else {
      this.onRegenerateMessage(target);
    }
  }

  private openImagePreview(signedUrl: string, title: string): void {
    this.previewScale = 1.0;
    this.previewPinchBase = 1.0;
    this.previewOffsetX = 0;
    this.previewOffsetY = 0;
    this.previewPanStartX = 0;
    this.previewPanStartY = 0;
    this.previewImageUrl = signedUrl;
    this.previewImageTitle = title;
  }

  private closeImagePreview(): void {
    this.previewImageUrl = '';
    this.previewImageTitle = '';
    this.previewScale = 1.0;
    this.previewPinchBase = 1.0;
    this.previewOffsetX = 0;
    this.previewOffsetY = 0;
  }

  private togglePreviewDoubleTapZoom(): void {
    triggerLightTap();
    const anim: AnimateParam = { duration: 200, curve: Curve.FastOutSlowIn };
    if (this.previewScale > 1.1) {
      animateTo(anim, () => {
        this.previewScale = 1.0;
        this.previewOffsetX = 0;
        this.previewOffsetY = 0;
      });
      this.previewPinchBase = 1.0;
    } else {
      animateTo(anim, () => {
        this.previewScale = 2.2;
        this.previewOffsetX = 0;
        this.previewOffsetY = 0;
      });
      this.previewPinchBase = 2.2;
    }
  }

  private buildSheetOptions(): SheetOptions {
    if (this.activeSheet === 'attach' || this.activeSheet === 'msg_menu') {
      const compactOpts: SheetOptions = {
        detents: [230],
        dragBar: true,
        backgroundColor: this.colors.elevated,
        preferType: SheetType.BOTTOM,
        onDisappear: () => {
          this.sheetVisible = false;
          this.activeSheet = '';
          this.menuTargetMsg = null;
          this.menuCleanText = '';
        }
      };
      return compactOpts;
    }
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

  private isDeepThinkingEnabled(): boolean {
    return this.selectedEffort === 'high' || this.selectedEffort === 'xhigh' || this.selectedEffort === 'max';
  }

  private toggleDeepThinking(): void {
    triggerLightTap();
    const nextEffort: string = this.isDeepThinkingEnabled() ? '' : 'high';
    this.onSelectModel(this.selectedModelId, nextEffort);
  }

  private getModelFeatureHint(m: ModelInfo): string {
    const hints: string[] = [];
    if (m.supportsVision) {
      hints.push('支持识图');
    }
    if (m.contextWindow >= 100000) {
      hints.push('长文本');
    }
    return hints.join(' · ');
  }

  private getModelDisplayName(m: ModelInfo): string {
    if (m.displayName.trim().length > 0) {
      return m.displayName.trim();
    }
    return '智能模型';
  }

  private getPhaseStatusLabel(): string {
    const label: string = humanizeStageStatus(this.turnStatus, this.turnDetail);
    if (label.length > 0) {
      return label;
    }
    if (this.streaming) {
      return '正在处理你的请求…';
    }
    return '';
  }

  private shouldShowStatusStrip(): boolean {
    if (!this.streaming) {
      return false;
    }
    // Avoid duplicating spinner when the active streaming message is already visible
    if (this.messages.length > 0) {
      const last: ChatMessage = this.messages[this.messages.length - 1];
      if (last.role === 'assistant' && last.streaming) {
        return false;
      }
    }
    return this.getPhaseStatusLabel().length > 0;
  }

  private fillComposerDraft(text: string): void {
    this.draftFillText = text;
    this.draftFillTick += 1;
  }

  private handleComposerSubmit(textToSend: string): void {
    if (this.streaming) {
      return;
    }
    if (textToSend.length === 0 && this.pendingMedia.length === 0) {
      return;
    }
    this.userScrolledUp = false;
    this.isAtBottom = true;
    const mediaToSend: MediaAttachment[] = this.pendingMedia.slice();
    this.pendingMedia = [];
    this.onSendMessage(textToSend, mediaToSend);
  }

  private handleOptionSend(text: string, media: MediaAttachment[]): void {
    if (this.streaming) {
      return;
    }
    this.userScrolledUp = false;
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

  private async pickAndUploadCameraPhoto(): Promise<void> {
    if (this.attachUploading) {
      return;
    }
    triggerLightTap();
    try {
      const ctx: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
      const pickerProfile: cameraPicker.PickerProfile = {
        cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK
      };
      const result: cameraPicker.PickerResult = await cameraPicker.pick(
        ctx,
        [cameraPicker.PickerMediaType.PHOTO],
        pickerProfile
      );
      if (result.resultCode === 0 && result.resultUri !== undefined && result.resultUri.length > 0) {
        await this.uploadSelectedUris([result.resultUri], true);
      }
    } catch (err) {
      const e: BusinessError = err as BusinessError;
      if (e.code !== undefined) {
        promptAction.showToast({ message: '当前设备无法唤起系统相机', duration: 1800 });
      }
    }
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
      const readRes: UriReadResult = await readUriToArrayBufferAsync(uri);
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
      Column({ space: 20 }) {
        Column({ space: 10 }) {
          Image($r('app.media.ic_brand_mark'))
            .width(52)
            .height(52)
            .borderRadius(14)
            .objectFit(ImageFit.Contain)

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
        .margin({ top: 44, bottom: 8 })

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
      this.fillComposerDraft(card.prompt);
    })
  }

  @Builder
  ModelPickerSheetBuilder() {
    // Clean model selector: model display name + concise Chinese capability tags + check icon only
    // Zero engine name, zero 6-tier effort buttons, zero cost multiplier, zero technical ID
    Column({ space: 14 }) {
      Row() {
        Text('选择模型')
          .fontSize(16.5)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('关闭')
          .fontSize(14)
          .fontColor(this.colors.muted)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerLightTap();
            this.closeActiveSheet();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Scroll() {
        Column({ space: 8 }) {
          if (this.models.length === 0) {
            Text('当前将使用默认智能模型为你服务。')
              .fontSize(13.5)
              .fontColor(this.colors.faint)
              .padding({ top: 16, bottom: 16 })
          } else {
            ForEach(this.models, (m: ModelInfo) => {
              Row({ space: 10 }) {
                Column({ space: 4 }) {
                  Row({ space: 6 }) {
                    Text(this.getModelDisplayName(m))
                      .fontSize(15)
                      .fontWeight(FontWeight.Medium)
                      .fontColor(m.locked ? this.colors.faint : this.colors.fg)
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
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
                      .fontSize(12)
                      .fontColor(this.colors.faint)
                  }
                }
                .layoutWeight(1)
                .alignItems(HorizontalAlign.Start)

                if (this.selectedModelId === m.id) {
                  Image($r('app.media.ic_nav_check'))
                    .width(18)
                    .height(18)
                    .fillColor(this.colors.accent)
                } else if (m.locked) {
                  Text(m.minPlanName.length > 0 ? m.minPlanName : '未解锁')
                    .fontSize(11.5)
                    .fontColor(this.colors.faint)
                }
              }
              .width('100%')
              .padding({ left: 14, right: 14, top: 12, bottom: 12 })
              .borderRadius(12)
              .backgroundColor(this.selectedModelId === m.id ? this.colors.accentSoft : this.colors.bg)
              .border({
                width: 1,
                color: this.selectedModelId === m.id ? this.colors.accent : this.colors.border
              })
              .onClick(() => {
                if (!m.locked) {
                  triggerConfirmTap();
                  this.closeActiveSheet();
                  this.onSelectModel(m.id, this.selectedEffort);
                }
              })
            }, (m: ModelInfo) => m.id)
          }
        }
        .width('100%')
      }
      .width('100%')
      .constraintSize({ maxHeight: 360 })
      .scrollBar(BarState.Off)
      .edgeEffect(EdgeEffect.Spring)
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 28 })
  }

  @Builder
  AttachmentSheetBuilder() {
    // 3 native media actions: 拍照 + 相册图片 + 选择文件 (no environment switcher)
    Column({ space: 14 }) {
      Row() {
        Text('添加附件')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        if (this.attachUploading) {
          Row({ space: 6 }) {
            LoadingProgress()
              .width(14)
              .height(14)
              .color(this.colors.accent)
            Text('正在上传…')
              .fontSize(12.5)
              .fontColor(this.colors.faint)
          }
        }
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row({ space: 10 }) {
        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_camera'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('拍照')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadCameraPhoto();
        })

        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_image'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('相册图片')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadImages();
        })

        Column({ space: 9 }) {
          Stack({ alignContent: Alignment.Center }) {
            Image($r('app.media.ic_nav_file'))
              .width(23)
              .height(23)
              .fillColor(this.colors.accent)
          }
          .width(44)
          .height(44)
          .borderRadius(13)
          .backgroundColor(this.colors.accentSoft)

          Text('选择文件')
            .fontSize(13.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
        }
        .layoutWeight(1)
        .padding({ top: 16, bottom: 16 })
        .backgroundColor(this.colors.bg)
        .borderRadius(14)
        .border({ width: 1, color: this.colors.border })
        .alignItems(HorizontalAlign.Center)
        .opacity(this.attachUploading ? 0.55 : 1.0)
        .onClick(() => {
          this.pickAndUploadFiles();
        })
      }
      .width('100%')
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 24 })
  }

  @Builder
  MessageMenuSheetBuilder() {
    Column({ space: 10 }) {
      Row() {
        Text('消息操作')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(this.colors.fg)
        Blank()
        Text('取消')
          .fontSize(14)
          .fontColor(this.colors.muted)
          .padding({ left: 10, right: 4, top: 4, bottom: 4 })
          .onClick(() => {
            triggerLightTap();
            this.closeActiveSheet();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      Row({ space: 10 }) {
        Image($r('app.media.ic_nav_copy'))
          .width(18)
          .height(18)
          .fillColor(this.colors.fg)
        Text(this.menuTargetMsg !== null && this.menuTargetMsg.role === 'user' ? '复制内容' : '复制干净正文')
          .fontSize(14.5)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.colors.fg)
          .layoutWeight(1)
      }
      .width('100%')
      .height(48)
      .padding({ left: 14, right: 14 })
      .backgroundColor(this.colors.bg)
      .borderRadius(12)
      .border({ width: 1, color: this.colors.border })
      .alignItems(VerticalAlign.Center)
      .onClick(() => {
        this.copyMenuCleanText();
      })

      if (!this.streaming && this.menuTargetMsg !== null) {
        Row({ space: 10 }) {
          Image($r('app.media.ic_nav_refresh'))
            .width(18)
            .height(18)
            .fillColor(this.colors.accent)
          Text(this.menuTargetMsg.role === 'user' ? '重新发送' : '重新生成回答')
            .fontSize(14.5)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.fg)
            .layoutWeight(1)
        }
        .width('100%')
        .height(48)
        .padding({ left: 14, right: 14 })
        .backgroundColor(this.colors.bg)
        .borderRadius(12)
        .border({ width: 1, color: this.colors.border })
        .alignItems(VerticalAlign.Center)
        .onClick(() => {
          this.resendMenuMessage();
        })
      }
    }
    .width('100%')
    .padding({ left: 18, right: 18, top: 8, bottom: 24 })
  }

  @Builder
  ActiveSheetBuilder() {
    if (this.activeSheet === 'model') {
      this.ModelPickerSheetBuilder()
    } else if (this.activeSheet === 'attach') {
      this.AttachmentSheetBuilder()
    } else if (this.activeSheet === 'msg_menu') {
      this.MessageMenuSheetBuilder()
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
            this.closeImagePreview();
          })

        Column() {
          Image(this.previewImageUrl)
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .scale({ x: this.previewScale, y: this.previewScale })
            .translate({ x: this.previewOffsetX, y: this.previewOffsetY })
            .gesture(
              GestureGroup(
                GestureMode.Parallel,
                PinchGesture({ fingers: 2 })
                  .onActionStart(() => {
                    this.previewPinchBase = this.previewScale;
                  })
                  .onActionUpdate((event: GestureEvent) => {
                    let nextScale: number = this.previewPinchBase * event.scale;
                    if (nextScale < 0.8) {
                      nextScale = 0.8;
                    } else if (nextScale > 4.0) {
                      nextScale = 4.0;
                    }
                    this.previewScale = nextScale;
                  })
                  .onActionEnd(() => {
                    if (this.previewScale < 1.05) {
                      const anim: AnimateParam = { duration: 180, curve: Curve.FastOutSlowIn };
                      animateTo(anim, () => {
                        this.previewScale = 1.0;
                        this.previewOffsetX = 0;
                        this.previewOffsetY = 0;
                      });
                      this.previewPinchBase = 1.0;
                    } else {
                      this.previewPinchBase = this.previewScale;
                    }
                  }),
                TapGesture({ count: 2 })
                  .onAction(() => {
                    this.togglePreviewDoubleTapZoom();
                  }),
                PanGesture({ fingers: 1, distance: 6 })
                  .onActionStart(() => {
                    this.previewPanStartX = this.previewOffsetX;
                    this.previewPanStartY = this.previewOffsetY;
                  })
                  .onActionUpdate((event: GestureEvent) => {
                    if (this.previewScale > 1.05) {
                      this.previewOffsetX = this.previewPanStartX + event.offsetX;
                      this.previewOffsetY = this.previewPanStartY + event.offsetY;
                    }
                  })
              )
            )
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .padding({ top: 56, bottom: 48, left: 12, right: 12 })
        .clip(true)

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
              this.closeImagePreview();
            })
        }
        .width('100%')
        .height(52)
        .padding({ left: 16, right: 16 })
        .alignItems(VerticalAlign.Center)

        Row() {
          Text(this.previewScale > 1.05 ? '双击还原 · 拖动查看细节' : '双指缩放 · 双击放大')
            .fontSize(11.5)
            .fontColor('#CCFFFFFF')
            .padding({ left: 12, right: 12, top: 5, bottom: 5 })
            .backgroundColor('#55000000')
            .borderRadius(999)
        }
        .width('100%')
        .justifyContent(FlexAlign.Center)
        .position({ x: 0, y: '92%' })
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
              LazyForEach(this.messageDataSource, (msg: ChatMessage) => {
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
                    onOpenExploreRoute: (path: string, title: string) => {
                      this.onOpenExploreRoute(path, title);
                    },
                    onPreviewImage: (signedUrl: string, title: string) => {
                      this.openImagePreview(signedUrl, title);
                    },
                    onOpenMessageMenu: (targetMsg: ChatMessage, cleanText: string) => {
                      this.openMessageMenu(targetMsg, cleanText);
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
            .cachedCount(4)
            .width('100%')
            .height('100%')
            .padding({ top: 14, bottom: 10 })
            .scrollBar(BarState.Off)
            .edgeEffect(EdgeEffect.Spring)
            .onScrollIndex((start: number, end: number) => {
              this.handleListScrollIndex(start, end);
            })
            .onWillScroll((scrollOffset: number, scrollState: ScrollState) => {
              this.handleListWillScroll(scrollOffset, scrollState);
            })
            .onReachEnd(() => {
              this.userScrolledUp = false;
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

        // Subtle Live Phase Status Strip (only when no active streaming message bubble is visible yet)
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

        // Next Prediction Chips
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
                    this.fillComposerDraft(chip);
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

        // Minimal Floating Input Box: [+] + TextArea + [深度思考] + [Send/Stop]
        ChatComposerBar({
          colors: this.colors,
          bottomInsetVp: this.bottomInsetVp,
          streaming: this.streaming,
          deepThinkingEnabled: this.isDeepThinkingEnabled(),
          pendingMedia: this.pendingMedia,
          externalDraftText: this.draftFillText,
          externalDraftTick: this.draftFillTick,
          onOpenAttach: () => {
            this.openAttachSheet();
          },
          onToggleDeepThinking: () => {
            this.toggleDeepThinking();
          },
          onRemovePendingMedia: (idx: number) => {
            this.removePendingMedia(idx);
          },
          onSubmitDraft: (text: string) => {
            this.handleComposerSubmit(text);
          },
          onStopGeneration: () => {
            this.onStopGeneration();
          }
        })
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
