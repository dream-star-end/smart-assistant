import { InlineSpan, MarkdownBlock, OptionGroup, OptionItem, ParsedAssistant } from './Models';

export { ParsedAssistant } from './Models';

const MAX_INLINE_SPAN_CACHE_SIZE: number = 512;
const inlineSpanCache: Map<string, InlineSpan[]> = new Map<string, InlineSpan[]>();

class StreamParseCheckpoint {
  prefix: string = '';
  lastFullLen: number = 0;
  blocks: MarkdownBlock[] = [];
  optionGroups: OptionGroup[] = [];
  nextSuggestion: string = '';
  cleanedPrefix: string = '';
  hasCleanedPrefix: boolean = false;
  copyPrefix: string = '';
  hasCopyPrefix: boolean = false;
  emittedMediaUrls: string[] = [];
}

const STREAM_CHECKPOINT_SLOTS: number = 2;
const streamCheckpoints: StreamParseCheckpoint[] = [];

export function clearInlineSpanCache(): void {
  inlineSpanCache.clear();
  streamCheckpoints.length = 0;
}

class MediaEmbedCandidate {
  blockType: string = 'file_card'; // 'image' | 'file_card'
  mediaKind: string = 'file'; // 'image' | 'video' | 'audio' | 'file'
  url: string = '';
  alt: string = '';
  filename: string = '';
}

const ARTIFACT_PREFIXES: string[] = [
  '/home/agent/.openclaude/generated/',
  '/home/agent/.openclaude/uploads/',
  '/root/.openclaude/generated/',
  '/root/.openclaude/uploads/'
];

const IMAGE_EXTS: string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'heic', 'heif'];
const VIDEO_EXTS: string[] = ['mp4', 'webm', 'mov', 'm4v', 'mkv'];
const AUDIO_EXTS: string[] = ['mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac', 'aac', 'opus', 'silk', 'amr'];

function arrayHasStr(arr: string[], target: string): boolean {
  for (let i: number = 0; i < arr.length; i++) {
    if (arr[i] === target) {
      return true;
    }
  }
  return false;
}

function isArtifactContainerPath(path: string): boolean {
  for (let i: number = 0; i < ARTIFACT_PREFIXES.length; i++) {
    if (path.startsWith(ARTIFACT_PREFIXES[i])) {
      return true;
    }
  }
  return false;
}

function normalizeEmbedCandidate(raw: string): string {
  let s: string = raw.trim();
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    s = s.substring(1, s.length - 1).trim();
  }
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.substring(1, s.length - 1).trim();
  }
  if (s.toLowerCase().startsWith('file:///')) {
    const stripped: string = s.substring(7);
    if (isArtifactContainerPath(stripped)) {
      s = stripped;
    }
  }
  return s;
}

function hasShellMetaChars(s: string): boolean {
  for (let i: number = 0; i < s.length; i++) {
    const ch: string = s.charAt(i);
    if (
      ch === '\r' ||
      ch === '\n' ||
      ch === ';' ||
      ch === '&' ||
      ch === '|' ||
      ch === '<' ||
      ch === '>' ||
      ch === '`' ||
      ch === '$'
    ) {
      return true;
    }
  }
  return false;
}

function extractPathBasename(rawPath: string): string {
  let clean: string = rawPath;
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  const hIdx: number = clean.indexOf('#');
  if (hIdx >= 0) {
    clean = clean.substring(0, hIdx);
  }
  const slashIdx: number = clean.lastIndexOf('/');
  let name: string = slashIdx >= 0 ? clean.substring(slashIdx + 1) : clean;
  try {
    name = decodeURIComponent(name);
  } catch (_err) {
    // Keep undecoded filename
  }
  return name.trim();
}

function extractFileExtLower(filename: string): string {
  const dotIdx: number = filename.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx >= filename.length - 1) {
    return '';
  }
  const ext: string = filename.substring(dotIdx + 1).toLowerCase();
  if (ext.length === 0 || ext.length > 10) {
    return '';
  }
  const firstCode: number = ext.charCodeAt(0);
  if (firstCode < 97 || firstCode > 122) {
    return '';
  }
  for (let i: number = 1; i < ext.length; i++) {
    const c: number = ext.charCodeAt(i);
    const isAlpha: boolean = c >= 97 && c <= 122;
    const isDigit: boolean = c >= 48 && c <= 57;
    if (!isAlpha && !isDigit) {
      return '';
    }
  }
  return ext;
}

function hasPathTraversal(path: string): boolean {
  let clean: string = path;
  const qIdx: number = clean.indexOf('?');
  if (qIdx >= 0) {
    clean = clean.substring(0, qIdx);
  }
  const segs: string[] = clean.split('/');
  for (let i: number = 0; i < segs.length; i++) {
    if (segs[i] === '.' || segs[i] === '..') {
      return true;
    }
  }
  return false;
}

function classifyMediaPath(raw: string, allowApiMedia: boolean): MediaEmbedCandidate | null {
  const s: string = normalizeEmbedCandidate(raw);
  if (s.length === 0 || hasShellMetaChars(s)) {
    return null;
  }
  const isArtifact: boolean = isArtifactContainerPath(s);
  const isApiMedia: boolean = allowApiMedia && (s.startsWith('/api/media/') || s.startsWith('/api/media-signed'));
  if (!isArtifact && !isApiMedia) {
    return null;
  }
  if (s.endsWith('/') || hasPathTraversal(s)) {
    return null;
  }
  const filename: string = extractPathBasename(s);
  const ext: string = extractFileExtLower(filename);
  if (ext.length === 0 && !s.startsWith('/api/media-signed')) {
    return null;
  }
  const candidate: MediaEmbedCandidate = new MediaEmbedCandidate();
  candidate.url = s;
  candidate.filename = filename.length > 0 ? filename : '附件';
  if (arrayHasStr(IMAGE_EXTS, ext)) {
    candidate.blockType = 'image';
    candidate.mediaKind = 'image';
  } else if (arrayHasStr(VIDEO_EXTS, ext)) {
    candidate.blockType = 'file_card';
    candidate.mediaKind = 'video';
  } else if (arrayHasStr(AUDIO_EXTS, ext)) {
    candidate.blockType = 'file_card';
    candidate.mediaKind = 'audio';
  } else {
    candidate.blockType = 'file_card';
    candidate.mediaKind = 'file';
  }
  return candidate;
}

function isMediaPathStopChar(ch: string): boolean {
  if (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '<' ||
    ch === '>' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`' ||
    ch === '(' ||
    ch === ')' ||
    ch === '[' ||
    ch === ']' ||
    ch === '{' ||
    ch === '}' ||
    ch === ',' ||
    ch === ';'
  ) {
    return true;
  }
  const code: number = ch.charCodeAt(0);
  if (code >= 0x4E00 || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) {
    return true;
  }
  return false;
}

function matchArtifactPrefixAt(text: string, pos: number): boolean {
  if (startsWithAt(text, pos, 'file:///')) {
    for (let i: number = 0; i < ARTIFACT_PREFIXES.length; i++) {
      if (startsWithAt(text, pos + 7, ARTIFACT_PREFIXES[i])) {
        return true;
      }
    }
    return false;
  }
  for (let i: number = 0; i < ARTIFACT_PREFIXES.length; i++) {
    if (startsWithAt(text, pos, ARTIFACT_PREFIXES[i])) {
      return true;
    }
  }
  if (startsWithAt(text, pos, '/api/media/')) {
    return true;
  }
  return false;
}

function tryParseStandaloneMarkdownImage(trimmed: string): MediaEmbedCandidate | null {
  if (!trimmed.startsWith('![')) {
    return null;
  }
  const closeBracket: number = findClosingBracket(trimmed, 1);
  if (closeBracket < 2 || closeBracket + 1 >= trimmed.length || trimmed.charAt(closeBracket + 1) !== '(') {
    return null;
  }
  const closeParen: number = findClosingParen(trimmed, closeBracket + 1);
  if (closeParen !== trimmed.length - 1 || closeParen <= closeBracket + 2) {
    return null;
  }
  const alt: string = trimmed.substring(2, closeBracket).trim();
  const rawTarget: string = trimmed.substring(closeBracket + 2, closeParen).trim();
  if (rawTarget.length === 0) {
    return null;
  }
  let targetUrl: string = rawTarget;
  const spIdx: number = targetUrl.indexOf(' ');
  if (spIdx > 0 && (targetUrl.includes('"') || targetUrl.includes("'"))) {
    targetUrl = targetUrl.substring(0, spIdx).trim();
  }
  const normalizedTarget: string = normalizeEmbedCandidate(targetUrl);
  if (normalizedTarget.length === 0) {
    return null;
  }
  const candidate: MediaEmbedCandidate = new MediaEmbedCandidate();
  candidate.blockType = 'image';
  candidate.mediaKind = 'image';
  candidate.url = normalizedTarget;
  candidate.alt = alt;
  const baseName: string = extractPathBasename(normalizedTarget);
  candidate.filename = baseName.length > 0 ? baseName : (alt.length > 0 ? alt : '图片');
  return candidate;
}

function mayContainInlineMedia(text: string): boolean {
  return (
    text.indexOf('![') >= 0 ||
    text.indexOf('`') >= 0 ||
    text.indexOf('/home/') >= 0 ||
    text.indexOf('/root/') >= 0 ||
    text.indexOf('/api/media') >= 0 ||
    text.indexOf('file:///') >= 0
  );
}

function extractInlineMediaCandidates(text: string): MediaEmbedCandidate[] {
  const out: MediaEmbedCandidate[] = [];
  if (!mayContainInlineMedia(text)) {
    return out;
  }
  const seen: Map<string, boolean> = new Map<string, boolean>();
  const addUnique = (c: MediaEmbedCandidate | null): void => {
    if (c === null || c.url.length === 0 || seen.get(c.url) === true) {
      return;
    }
    seen.set(c.url, true);
    out.push(c);
  };

  const len: number = text.length;
  let i: number = 0;
  while (i < len) {
    const ch: string = text.charAt(i);
    // Inline markdown image ![alt](url)
    if (ch === '!' && i + 1 < len && text.charAt(i + 1) === '[') {
      const closeBracket: number = findClosingBracket(text, i + 1);
      if (closeBracket > i + 1 && closeBracket + 1 < len && text.charAt(closeBracket + 1) === '(') {
        const closeParen: number = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const snippet: string = text.substring(i, closeParen + 1);
          const parsedImg: MediaEmbedCandidate | null = tryParseStandaloneMarkdownImage(snippet);
          if (parsedImg !== null) {
            addUnique(parsedImg);
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Inline code `/home/agent/.openclaude/generated/...`
    if (ch === '`') {
      const closeTick: number = text.indexOf('`', i + 1);
      if (closeTick > i + 1) {
        const inner: string = text.substring(i + 1, closeTick);
        const classified: MediaEmbedCandidate | null = classifyMediaPath(inner, true);
        if (classified !== null) {
          addUnique(classified);
        }
        i = closeTick + 1;
        continue;
      }
    }

    // Bare artifact container path or /api/media/...
    if ((ch === '/' || ch === 'f') && matchArtifactPrefixAt(text, i)) {
      let end: number = i;
      while (end < len && !isMediaPathStopChar(text.charAt(end))) {
        end++;
      }
      const cleanToken: string = trimTrailingUrlPunct(text.substring(i, end));
      const classified: MediaEmbedCandidate | null = classifyMediaPath(cleanToken, true);
      if (classified !== null) {
        addUnique(classified);
        i = end;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

function buildMediaMarkdownBlock(c: MediaEmbedCandidate): MarkdownBlock {
  const b: MarkdownBlock = new MarkdownBlock();
  b.type = c.blockType;
  b.mediaUrl = c.url;
  b.mediaAlt = c.alt;
  b.mediaKind = c.mediaKind;
  b.filename = c.filename;
  b.text = c.alt.length > 0 ? c.alt : c.filename;
  return b;
}

interface RawOptionEntry {
  label?: string;
  title?: string;
  value?: string;
  desc?: string;
  description?: string;
}

interface RawOptionGroupJson {
  question?: string;
  title?: string;
  header?: string;
  multi?: boolean;
  multiSelect?: boolean;
  options?: Array<RawOptionEntry | string>;
}

interface RawUiJson {
  type?: string;
  text?: string;
  suggestion?: string;
  prompt?: string;
  next?: string;
  question?: string;
  title?: string;
  multi?: boolean;
  multiSelect?: boolean;
  options?: Array<RawOptionEntry | string>;
  questions?: RawOptionGroupJson[];
}

function isNextPredictionType(rawType: string): boolean {
  const t: string = rawType.trim().toLowerCase();
  return (
    t === 'next' ||
    t === 'prediction' ||
    t === 'input-prediction' ||
    t === 'input_prediction' ||
    t === 'next-input' ||
    t === 'next_input'
  );
}

function startsWithAt(s: string, pos: number, needle: string): boolean {
  if (pos + needle.length > s.length) {
    return false;
  }
  for (let k: number = 0; k < needle.length; k++) {
    if (s.charAt(pos + k) !== needle.charAt(k)) {
      return false;
    }
  }
  return true;
}

function isUrlStopChar(ch: string): boolean {
  if (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '<' ||
    ch === '>' ||
    ch === '"' ||
    ch === "'" ||
    ch === '`'
  ) {
    return true;
  }
  const code: number = ch.charCodeAt(0);
  if (code >= 0x4E00 || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) {
    return true;
  }
  return false;
}

function countCharInStr(s: string, target: string): number {
  let count: number = 0;
  for (let i: number = 0; i < s.length; i++) {
    if (s.charAt(i) === target) {
      count++;
    }
  }
  return count;
}

function trimTrailingUrlPunct(rawUrl: string): string {
  let url: string = rawUrl;
  while (url.length > 0) {
    const last: string = url.charAt(url.length - 1);
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?') {
      url = url.substring(0, url.length - 1);
      continue;
    }
    if (last === ')' && countCharInStr(url, ')') > countCharInStr(url, '(')) {
      url = url.substring(0, url.length - 1);
      continue;
    }
    if (last === ']' && countCharInStr(url, ']') > countCharInStr(url, '[')) {
      url = url.substring(0, url.length - 1);
      continue;
    }
    if (last === '}' && countCharInStr(url, '}') > countCharInStr(url, '{')) {
      url = url.substring(0, url.length - 1);
      continue;
    }
    break;
  }
  return url;
}

function findClosingBracket(text: string, openIdx: number): number {
  let depth: number = 1;
  for (let i: number = openIdx + 1; i < text.length; i++) {
    const ch: string = text.charAt(i);
    if (ch === '\n') {
      return -1;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findClosingParen(text: string, openIdx: number): number {
  let depth: number = 1;
  for (let i: number = openIdx + 1; i < text.length; i++) {
    const ch: string = text.charAt(i);
    if (ch === '\n') {
      return -1;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findSingleStarClose(text: string, start: number): number {
  for (let i: number = start; i < text.length; i++) {
    const ch: string = text.charAt(i);
    if (ch === '\n') {
      return -1;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === '*') {
      if (i + 1 < text.length && text.charAt(i + 1) === '*') {
        i++;
        continue;
      }
      if (i > start && text.charAt(i - 1) !== ' ' && text.charAt(i - 1) !== '\t') {
        return i;
      }
    }
  }
  return -1;
}

function isEscapableMarkdownChar(ch: string): boolean {
  return (
    ch === '*' ||
    ch === '_' ||
    ch === '`' ||
    ch === '~' ||
    ch === '[' ||
    ch === ']' ||
    ch === '(' ||
    ch === ')' ||
    ch === '\\'
  );
}

function pushInlineSpan(
  out: InlineSpan[],
  text: string,
  bold: boolean,
  italic: boolean,
  strike: boolean,
  code: boolean,
  linkUrl: string
): void {
  if (text.length === 0) {
    return;
  }
  if (out.length > 0) {
    const prev: InlineSpan = out[out.length - 1];
    if (
      prev.bold === bold &&
      prev.italic === italic &&
      prev.strike === strike &&
      prev.code === code &&
      prev.linkUrl === linkUrl
    ) {
      prev.text = prev.text + text;
      return;
    }
  }
  const span: InlineSpan = new InlineSpan();
  span.text = text;
  span.bold = bold;
  span.italic = italic;
  span.strike = strike;
  span.code = code;
  span.linkUrl = linkUrl;
  out.push(span);
}

function isInlineTriggerCode(code: number): boolean {
  // \ (92), ` (96), ! (33), / (47), f (102), [ (91), h (104), * (42), ~ (126)
  return (
    code === 92 ||
    code === 96 ||
    code === 33 ||
    code === 47 ||
    code === 102 ||
    code === 91 ||
    code === 104 ||
    code === 42 ||
    code === 126
  );
}

function scanInlineSpans(
  text: string,
  bold: boolean,
  italic: boolean,
  strike: boolean,
  linkUrl: string,
  depth: number,
  out: InlineSpan[]
): void {
  const len: number = text.length;
  let i: number = 0;
  let plainStart: number = 0;

  while (i < len) {
    const code: number = text.charCodeAt(i);
    if (!isInlineTriggerCode(code)) {
      i += 1;
      while (i < len && !isInlineTriggerCode(text.charCodeAt(i))) {
        i += 1;
      }
      continue;
    }

    // Backslash escape for markdown punctuation
    if (code === 92 && i + 1 < len && isEscapableMarkdownChar(text.charAt(i + 1))) {
      if (i > plainStart) {
        pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
      }
      pushInlineSpan(out, text.charAt(i + 1), bold, italic, strike, false, linkUrl);
      i += 2;
      plainStart = i;
      continue;
    }

    // Inline code `code` (upgrade artifact container paths to clickable media links)
    if (code === 96) {
      const closeTick: number = text.indexOf('`', i + 1);
      if (closeTick > i + 1) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        const codeText: string = text.substring(i + 1, closeTick);
        const mediaCand: MediaEmbedCandidate | null = linkUrl.length === 0 ? classifyMediaPath(codeText, true) : null;
        if (mediaCand !== null) {
          pushInlineSpan(out, mediaCand.filename, bold, italic, strike, false, 'clarvy-media://' + mediaCand.url);
        } else {
          pushInlineSpan(out, codeText, bold, italic, strike, true, linkUrl);
        }
        i = closeTick + 1;
        plainStart = i;
        continue;
      }
    }

    // Inline markdown image ![alt](url) -> concise clickable label (visual image block rendered below)
    if (code === 33 && i + 1 < len && text.charCodeAt(i + 1) === 91 && linkUrl.length === 0) {
      const closeBracket: number = findClosingBracket(text, i + 1);
      if (closeBracket > i + 1 && closeBracket + 1 < len && text.charCodeAt(closeBracket + 1) === 40) {
        const closeParen: number = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const imgCand: MediaEmbedCandidate | null = tryParseStandaloneMarkdownImage(text.substring(i, closeParen + 1));
          if (imgCand !== null) {
            if (i > plainStart) {
              pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
            }
            const label: string = imgCand.alt.length > 0 ? imgCand.alt : imgCand.filename;
            pushInlineSpan(out, label, bold, italic, strike, false, 'clarvy-media://' + imgCand.url);
            i = closeParen + 1;
            plainStart = i;
            continue;
          }
        }
      }
    }

    // Bare artifact container path /home/agent/.openclaude/{generated,uploads}/...
    if (linkUrl.length === 0 && (code === 47 || code === 102) && matchArtifactPrefixAt(text, i)) {
      let end: number = i;
      while (end < len && !isMediaPathStopChar(text.charAt(end))) {
        end++;
      }
      const cleanToken: string = trimTrailingUrlPunct(text.substring(i, end));
      const mediaCand: MediaEmbedCandidate | null = classifyMediaPath(cleanToken, true);
      if (mediaCand !== null) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        pushInlineSpan(out, mediaCand.filename, bold, italic, strike, false, 'clarvy-media://' + mediaCand.url);
        i += cleanToken.length;
        plainStart = i;
        continue;
      }
    }

    // Markdown link [label](url)
    if (code === 91 && linkUrl.length === 0) {
      const closeBracket: number = findClosingBracket(text, i);
      if (closeBracket > i + 1 && closeBracket + 1 < len && text.charCodeAt(closeBracket + 1) === 40) {
        const closeParen: number = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label: string = text.substring(i + 1, closeBracket);
          const targetUrl: string = text.substring(closeBracket + 2, closeParen).trim();
          if (targetUrl.length > 0) {
            if (i > plainStart) {
              pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
            }
            if (depth < 3) {
              scanInlineSpans(label, bold, italic, strike, targetUrl, depth + 1, out);
            } else {
              pushInlineSpan(out, label, bold, italic, strike, false, targetUrl);
            }
            i = closeParen + 1;
            plainStart = i;
            continue;
          }
        }
      }
    }

    // Bare https:// or http:// link
    if (
      linkUrl.length === 0 &&
      code === 104 &&
      (startsWithAt(text, i, 'https://') || startsWithAt(text, i, 'http://'))
    ) {
      let end: number = i;
      while (end < len && !isUrlStopChar(text.charAt(end))) {
        end++;
      }
      const cleanUrl: string = trimTrailingUrlPunct(text.substring(i, end));
      if (cleanUrl.length > 8) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        pushInlineSpan(out, cleanUrl, bold, italic, strike, false, cleanUrl);
        i += cleanUrl.length;
        plainStart = i;
        continue;
      }
    }

    // Bold + italic ***text***
    if (
      code === 42 &&
      i + 3 < len &&
      text.charCodeAt(i + 1) === 42 &&
      text.charCodeAt(i + 2) === 42 &&
      text.charCodeAt(i + 3) !== 32 &&
      text.charCodeAt(i + 3) !== 10
    ) {
      const closeTriple: number = text.indexOf('***', i + 3);
      if (closeTriple > i + 3) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        const inner: string = text.substring(i + 3, closeTriple);
        if (depth < 3) {
          scanInlineSpans(inner, true, true, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, true, true, strike, false, linkUrl);
        }
        i = closeTriple + 3;
        plainStart = i;
        continue;
      }
    }

    // Bold **text**
    if (
      code === 42 &&
      i + 2 < len &&
      text.charCodeAt(i + 1) === 42 &&
      text.charCodeAt(i + 2) !== 32 &&
      text.charCodeAt(i + 2) !== 10 &&
      text.charCodeAt(i + 2) !== 42
    ) {
      const closeBold: number = text.indexOf('**', i + 2);
      if (closeBold > i + 2) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        const inner: string = text.substring(i + 2, closeBold);
        if (depth < 3) {
          scanInlineSpans(inner, true, italic, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, true, italic, strike, false, linkUrl);
        }
        i = closeBold + 2;
        plainStart = i;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (
      code === 126 &&
      i + 2 < len &&
      text.charCodeAt(i + 1) === 126 &&
      text.charCodeAt(i + 2) !== 32 &&
      text.charCodeAt(i + 2) !== 10
    ) {
      const closeStrike: number = text.indexOf('~~', i + 2);
      if (closeStrike > i + 2) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        const inner: string = text.substring(i + 2, closeStrike);
        if (depth < 3) {
          scanInlineSpans(inner, bold, italic, true, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, bold, italic, true, false, linkUrl);
        }
        i = closeStrike + 2;
        plainStart = i;
        continue;
      }
    }

    // Italic *text*
    if (
      code === 42 &&
      i + 1 < len &&
      text.charCodeAt(i + 1) !== 42 &&
      text.charCodeAt(i + 1) !== 32 &&
      text.charCodeAt(i + 1) !== 9 &&
      text.charCodeAt(i + 1) !== 10
    ) {
      const closeStar: number = findSingleStarClose(text, i + 1);
      if (closeStar > i + 1) {
        if (i > plainStart) {
          pushInlineSpan(out, text.substring(plainStart, i), bold, italic, strike, false, linkUrl);
        }
        const inner: string = text.substring(i + 1, closeStar);
        if (depth < 3) {
          scanInlineSpans(inner, bold, true, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, bold, true, strike, false, linkUrl);
        }
        i = closeStar + 1;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  if (len > plainStart) {
    pushInlineSpan(out, text.substring(plainStart, len), bold, italic, strike, false, linkUrl);
  }
}

export function parseInlineSpans(text: string): InlineSpan[] {
  if (text.length === 0) {
    return [];
  }
  const cached: InlineSpan[] | undefined = inlineSpanCache.get(text);
  if (cached !== undefined) {
    // True LRU touch
    inlineSpanCache.delete(text);
    inlineSpanCache.set(text, cached);
    return cached;
  }
  const out: InlineSpan[] = [];
  scanInlineSpans(text, false, false, false, '', 0, out);
  if (text.length <= 2048) {
    if (inlineSpanCache.size >= MAX_INLINE_SPAN_CACHE_SIZE) {
      let evictKey: string = '';
      inlineSpanCache.forEach((_v: InlineSpan[], k: string) => {
        if (evictKey.length === 0) {
          evictKey = k;
        }
      });
      if (evictKey.length > 0) {
        inlineSpanCache.delete(evictKey);
      }
    }
    inlineSpanCache.set(text, out);
  }
  return out;
}

function parseOptionItem(entry: RawOptionEntry | string): OptionItem | null {
  if (typeof entry === 'string') {
    const trimmed: string = entry.trim();
    if (trimmed.length === 0) {
      return null;
    }
    const item: OptionItem = new OptionItem();
    item.label = trimmed;
    item.desc = '';
    return item;
  }
  const label: string = (entry.label !== undefined && entry.label.length > 0)
    ? entry.label
    : ((entry.title !== undefined && entry.title.length > 0)
      ? entry.title
      : (entry.value !== undefined ? entry.value : ''));
  if (label.trim().length === 0) {
    return null;
  }
  const item: OptionItem = new OptionItem();
  item.label = label.trim();
  if (entry.desc !== undefined && entry.desc.length > 0) {
    item.desc = entry.desc.trim();
  } else if (entry.description !== undefined && entry.description.length > 0) {
    item.desc = entry.description.trim();
  }
  return item;
}

function parseSingleGroup(raw: RawOptionGroupJson): OptionGroup | null {
  if (raw.options === undefined || !Array.isArray(raw.options) || raw.options.length === 0) {
    return null;
  }
  const group: OptionGroup = new OptionGroup();
  if (raw.question !== undefined && raw.question.length > 0) {
    group.question = raw.question.trim();
  } else if (raw.title !== undefined && raw.title.length > 0) {
    group.question = raw.title.trim();
  } else if (raw.header !== undefined && raw.header.length > 0) {
    group.question = raw.header.trim();
  }
  group.multi = raw.multi === true || raw.multiSelect === true;
  for (let i: number = 0; i < raw.options.length; i++) {
    const parsed: OptionItem | null = parseOptionItem(raw.options[i]);
    if (parsed !== null) {
      group.options.push(parsed);
    }
  }
  return group.options.length > 0 ? group : null;
}

function parseOptionsJson(jsonStr: string): OptionGroup[] {
  const groups: OptionGroup[] = [];
  const trimmed: string = jsonStr.trim();
  if (trimmed.length === 0) {
    return groups;
  }
  try {
    if (trimmed.startsWith('[')) {
      const arr: Array<RawOptionGroupJson | RawOptionEntry | string> =
        JSON.parse(trimmed) as Array<RawOptionGroupJson | RawOptionEntry | string>;
      if (Array.isArray(arr) && arr.length > 0) {
        const first: RawOptionGroupJson | RawOptionEntry | string = arr[0];
        if (typeof first !== 'string' && (first as RawOptionGroupJson).options !== undefined) {
          for (let i: number = 0; i < arr.length; i++) {
            const g: OptionGroup | null = parseSingleGroup(arr[i] as RawOptionGroupJson);
            if (g !== null) {
              groups.push(g);
            }
          }
        } else {
          const single: OptionGroup = new OptionGroup();
          for (let i: number = 0; i < arr.length; i++) {
            const item: OptionItem | null = parseOptionItem(arr[i] as RawOptionEntry | string);
            if (item !== null) {
              single.options.push(item);
            }
          }
          if (single.options.length > 0) {
            groups.push(single);
          }
        }
      }
      return groups;
    }
    const obj: RawUiJson = JSON.parse(trimmed) as RawUiJson;
    if (obj.questions !== undefined && Array.isArray(obj.questions)) {
      for (let i: number = 0; i < obj.questions.length; i++) {
        const g: OptionGroup | null = parseSingleGroup(obj.questions[i]);
        if (g !== null) {
          groups.push(g);
        }
      }
    } else if (obj.options !== undefined && Array.isArray(obj.options)) {
      const rawGroup: RawOptionGroupJson = {
        question: obj.question,
        title: obj.title,
        multi: obj.multi,
        multiSelect: obj.multiSelect,
        options: obj.options
      };
      const g: OptionGroup | null = parseSingleGroup(rawGroup);
      if (g !== null) {
        groups.push(g);
      }
    }
  } catch (err) {
    // Ignore malformed or partial streaming options JSON
  }
  return groups;
}

function parseNextBlock(content: string): string {
  const trimmed: string = content.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (trimmed.startsWith('{')) {
    try {
      const obj: RawUiJson = JSON.parse(trimmed) as RawUiJson;
      if (obj.text !== undefined && obj.text.trim().length > 0) {
        return obj.text.trim();
      }
      if (obj.suggestion !== undefined && obj.suggestion.trim().length > 0) {
        return obj.suggestion.trim();
      }
      if (obj.prompt !== undefined && obj.prompt.trim().length > 0) {
        return obj.prompt.trim();
      }
      if (obj.next !== undefined && obj.next.trim().length > 0) {
        return obj.next.trim();
      }
    } catch (err) {
      return '';
    }
  }
  return trimmed;
}

function isOrderedListLine(trimmed: string): boolean {
  let idx: number = 0;
  while (idx < trimmed.length) {
    const ch: string = trimmed.charAt(idx);
    if (ch >= '0' && ch <= '9') {
      idx++;
    } else {
      break;
    }
  }
  if (idx === 0 || idx >= trimmed.length - 1) {
    return false;
  }
  const sep: string = trimmed.charAt(idx);
  const next: string = trimmed.charAt(idx + 1);
  return (sep === '.' || sep === ')') && next === ' ';
}

function extractOrderedListNumber(trimmed: string): number {
  let numStr: string = '';
  for (let i: number = 0; i < trimmed.length; i++) {
    const ch: string = trimmed.charAt(i);
    if (ch >= '0' && ch <= '9') {
      numStr = numStr + ch;
    } else {
      break;
    }
  }
  if (numStr.length === 0) {
    return 1;
  }
  const parsed: number = parseInt(numStr, 10);
  if (isNaN(parsed) || parsed < 0) {
    return 1;
  }
  return parsed;
}

function stripListPrefix(trimmed: string): string {
  if (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('+ ')) {
    return trimmed.substring(2).trim();
  }
  let idx: number = 0;
  while (idx < trimmed.length) {
    const ch: string = trimmed.charAt(idx);
    if (ch >= '0' && ch <= '9') {
      idx++;
    } else {
      break;
    }
  }
  if (idx > 0 && idx + 1 < trimmed.length) {
    return trimmed.substring(idx + 2).trim();
  }
  return trimmed;
}

function isUnorderedListLine(trimmed: string): boolean {
  return trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('+ ');
}

function isHorizontalRule(trimmed: string): boolean {
  if (trimmed.length < 3) {
    return false;
  }
  const ch: string = trimmed.charAt(0);
  if (ch !== '-' && ch !== '*' && ch !== '_') {
    return false;
  }
  let count: number = 0;
  for (let i: number = 0; i < trimmed.length; i++) {
    const c: string = trimmed.charAt(i);
    if (c === ch) {
      count++;
    } else if (c !== ' ') {
      return false;
    }
  }
  return count >= 3;
}

function countHeadingLevel(trimmed: string): number {
  let level: number = 0;
  while (level < trimmed.length && level < 6 && trimmed.charAt(level) === '#') {
    level++;
  }
  if (level > 0 && level < trimmed.length && trimmed.charAt(level) === ' ') {
    return level;
  }
  return 0;
}

function splitTableRow(line: string): string[] {
  const trimmed: string = line.trim();
  if (trimmed.indexOf('|') < 0) {
    return [];
  }
  let work: string = trimmed;
  if (work.charCodeAt(0) === 124) {
    work = work.substring(1);
  }
  if (work.length > 0 && work.charCodeAt(work.length - 1) === 124 && (work.length < 2 || work.charCodeAt(work.length - 2) !== 92)) {
    work = work.substring(0, work.length - 1);
  }
  const cells: string[] = [];
  if (work.indexOf('\\|') < 0) {
    let start: number = 0;
    let barIdx: number = work.indexOf('|');
    while (barIdx >= 0) {
      cells.push(work.substring(start, barIdx).trim());
      start = barIdx + 1;
      barIdx = work.indexOf('|', start);
    }
    cells.push(work.substring(start).trim());
    return cells;
  }
  let cur: string = '';
  for (let i: number = 0; i < work.length; i++) {
    const ch: string = work.charAt(i);
    if (ch === '\\' && i + 1 < work.length && work.charAt(i + 1) === '|') {
      cur = cur + '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur = cur + ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed: string = line.trim();
  if (trimmed.length < 3 || !trimmed.includes('|') || !trimmed.includes('-')) {
    return false;
  }
  const cells: string[] = splitTableRow(trimmed);
  if (cells.length === 0) {
    return false;
  }
  for (let i: number = 0; i < cells.length; i++) {
    const c: string = cells[i].trim();
    if (c.length === 0) {
      return false;
    }
    let dashCount: number = 0;
    for (let j: number = 0; j < c.length; j++) {
      const ch: string = c.charAt(j);
      if (ch === '-') {
        dashCount++;
      } else if (ch !== ':' && ch !== ' ') {
        return false;
      }
    }
    if (dashCount < 1) {
      return false;
    }
  }
  return true;
}

function flushParagraph(buf: string[], blocks: MarkdownBlock[]): void {
  if (buf.length === 0) {
    return;
  }
  const text: string = buf.join('\n').trim();
  buf.length = 0;
  if (text.length > 0) {
    const block: MarkdownBlock = new MarkdownBlock();
    block.type = 'paragraph';
    block.text = text;
    blocks.push(block);
  }
}

function flushQuote(buf: string[], blocks: MarkdownBlock[]): void {
  if (buf.length === 0) {
    return;
  }
  const text: string = buf.join('\n').trim();
  buf.length = 0;
  if (text.length > 0) {
    const block: MarkdownBlock = new MarkdownBlock();
    block.type = 'quote';
    block.text = text;
    blocks.push(block);
  }
}

function flushList(items: string[], ordered: boolean, startNumber: number, blocks: MarkdownBlock[]): void {
  if (items.length === 0) {
    return;
  }
  const block: MarkdownBlock = new MarkdownBlock();
  block.type = 'list';
  block.ordered = ordered;
  block.startNumber = startNumber;
  block.items = items.slice();
  block.text = items.join('\n');
  items.length = 0;
  blocks.push(block);
}

function buildStreamingPlaceholder(langLower: string): MarkdownBlock {
  const placeholder: MarkdownBlock = new MarkdownBlock();
  placeholder.type = 'ui_card';
  placeholder.uiType = 'streaming_placeholder';
  placeholder.language = langLower;
  if (langLower === 'options') {
    placeholder.text = '正在整理选项…';
  } else if (langLower === 'next') {
    placeholder.text = '正在生成建议…';
  } else if (langLower === 'openui') {
    placeholder.text = '正在生成交互视图…';
  } else {
    placeholder.text = '正在生成视图…';
  }
  return placeholder;
}

function extractPrimaryFenceLang(rawInfo: string): string {
  const trimmed: string = rawInfo.trim();
  if (trimmed.length === 0) {
    return '';
  }
  for (let i: number = 0; i < trimmed.length; i++) {
    const c: number = trimmed.charCodeAt(i);
    if (c === 32 || c === 9 || c === 123) {
      return trimmed.substring(0, i).trim();
    }
  }
  return trimmed;
}

function countLeadingFenceChars(trimmed: string, fenceCode: number): number {
  let count: number = 0;
  while (count < trimmed.length && trimmed.charCodeAt(count) === fenceCode) {
    count++;
  }
  return count;
}

function isClosingFenceLine(trimmed: string, fenceChar: string, minLen: number): boolean {
  if (trimmed.length < minLen) {
    return false;
  }
  const fenceCode: number = fenceChar.charCodeAt(0);
  for (let i: number = 0; i < trimmed.length; i++) {
    if (trimmed.charCodeAt(i) !== fenceCode) {
      return false;
    }
  }
  return true;
}

function findGluedTrailingSpecialFence(line: string): number {
  const idx: number = line.lastIndexOf('```');
  if (idx <= 0) {
    return -1;
  }
  // Ensure there is non-whitespace prose before the glued fence
  const before: string = line.substring(0, idx).trim();
  if (before.length === 0) {
    return -1;
  }
  // Check the trailing tag after ``` (or ````)
  let tagStart: number = idx;
  while (tagStart < line.length && line.charCodeAt(tagStart) === 96) {
    tagStart++;
  }
  const primaryLang: string = extractPrimaryFenceLang(line.substring(tagStart)).toLowerCase();
  if (
    primaryLang === 'ui' ||
    primaryLang === 'openui' ||
    primaryLang === 'options' ||
    primaryLang === 'next'
  ) {
    return idx;
  }
  return -1;
}

export function parseAssistantMarkdown(rawText: string): ParsedAssistant {
  const result: ParsedAssistant = new ParsedAssistant();
  if (rawText.length === 0) {
    return result;
  }

  const normalized: string = rawText.indexOf('\r') >= 0
    ? rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    : rawText;

  // Incremental streaming fast-path: only activates when text strictly grew past a prior
  // safe blank-line block boundary (never bypasses cold parsing of identical static text).
  let resumeOffset: number = 0;
  let matchedCpIdx: number = -1;
  let baseCleanedPrefix: string = '';
  let hasBaseCleanedPrefix: boolean = false;
  let baseCopyPrefix: string = '';
  let hasBaseCopyPrefix: boolean = false;
  const cleanedLines: string[] = [];
  const copyLines: string[] = [];
  const emittedMediaUrls: Map<string, boolean> = new Map<string, boolean>();
  const emittedMediaOrder: string[] = [];

  for (let s: number = streamCheckpoints.length - 1; s >= 0; s--) {
    const cp: StreamParseCheckpoint = streamCheckpoints[s];
    if (
      cp.prefix.length > 0 &&
      normalized.length > cp.lastFullLen &&
      normalized.length > cp.prefix.length &&
      normalized.startsWith(cp.prefix)
    ) {
      resumeOffset = cp.prefix.length;
      matchedCpIdx = s;
      baseCleanedPrefix = cp.cleanedPrefix;
      hasBaseCleanedPrefix = cp.hasCleanedPrefix;
      baseCopyPrefix = cp.copyPrefix;
      hasBaseCopyPrefix = cp.hasCopyPrefix;
      for (let b: number = 0; b < cp.blocks.length; b++) {
        result.blocks.push(cp.blocks[b]);
      }
      for (let g: number = 0; g < cp.optionGroups.length; g++) {
        result.optionGroups.push(cp.optionGroups[g]);
      }
      result.nextSuggestion = cp.nextSuggestion;
      for (let m: number = 0; m < cp.emittedMediaUrls.length; m++) {
        const u: string = cp.emittedMediaUrls[m];
        emittedMediaUrls.set(u, true);
        emittedMediaOrder.push(u);
      }
      break;
    }
  }

  const tailText: string = resumeOffset > 0 ? normalized.substring(resumeOffset) : normalized;
  const lines: string[] = tailText.split('\n');

  let lastSafeEndOffset: number = resumeOffset;
  let lastSafeBlocksLen: number = result.blocks.length;
  let lastSafeOptionGroupsLen: number = result.optionGroups.length;
  let lastSafeNextSuggestion: string = result.nextSuggestion;
  let lastSafeCleanedLen: number = 0;
  let lastSafeCopyLen: number = 0;
  let lastSafeMediaLen: number = emittedMediaOrder.length;
  let curCharOffset: number = resumeOffset;

  const emitMediaBlockIfNew = (cand: MediaEmbedCandidate): void => {
    if (cand.url.length === 0 || emittedMediaUrls.get(cand.url) === true) {
      return;
    }
    emittedMediaUrls.set(cand.url, true);
    emittedMediaOrder.push(cand.url);
    result.blocks.push(buildMediaMarkdownBlock(cand));
  };

  const flushParagraphWithMedia = (): void => {
    if (paragraphBuf.length === 0) {
      return;
    }
    const rawPara: string = paragraphBuf.join('\n').trim();
    flushParagraph(paragraphBuf, result.blocks);
    if (rawPara.length > 0 && mayContainInlineMedia(rawPara)) {
      const embeds: MediaEmbedCandidate[] = extractInlineMediaCandidates(rawPara);
      for (let e: number = 0; e < embeds.length; e++) {
        emitMediaBlockIfNew(embeds[e]);
      }
    }
  };

  const flushListWithMedia = (): void => {
    if (listBuf.length === 0) {
      return;
    }
    const joinedList: string = listBuf.join('\n');
    flushList(listBuf, listOrdered, listStartNumber, result.blocks);
    if (joinedList.length > 0 && mayContainInlineMedia(joinedList)) {
      const embeds: MediaEmbedCandidate[] = extractInlineMediaCandidates(joinedList);
      for (let e: number = 0; e < embeds.length; e++) {
        emitMediaBlockIfNew(embeds[e]);
      }
    }
  };

  const paragraphBuf: string[] = [];
  const quoteBuf: string[] = [];
  const listBuf: string[] = [];
  let listOrdered: boolean = false;
  let listStartNumber: number = 1;

  let inFence: boolean = false;
  let fenceChar: string = '';
  let openFenceLen: number = 3;
  let fenceLang: string = '';
  let fenceLines: string[] = [];

  const resetFenceState = (): void => {
    fenceLines = [];
    inFence = false;
    fenceChar = '';
    openFenceLen = 3;
    fenceLang = '';
  };

  const finalizeFence = (closed: boolean): void => {
    const primaryLang: string = extractPrimaryFenceLang(fenceLang);
    const langLower: string = primaryLang.toLowerCase();
    const content: string = fenceLines.join('\n');
    const trimmedContent: string = content.trim();

    if (langLower === 'options') {
      if (closed) {
        const parsedGroups: OptionGroup[] = parseOptionsJson(content);
        for (let g: number = 0; g < parsedGroups.length; g++) {
          result.optionGroups.push(parsedGroups[g]);
        }
      } else {
        result.blocks.push(buildStreamingPlaceholder('options'));
        cleanedLines.push('```options');
      }
      resetFenceState();
      return;
    }

    if (langLower === 'next') {
      if (closed) {
        const nextVal: string = parseNextBlock(content);
        if (nextVal.length > 0) {
          result.nextSuggestion = nextVal;
        }
      } else {
        result.blocks.push(buildStreamingPlaceholder('next'));
        cleanedLines.push('```next');
      }
      resetFenceState();
      return;
    }

    if (langLower === 'ui') {
      if (!closed) {
        result.blocks.push(buildStreamingPlaceholder('ui'));
        cleanedLines.push('```ui');
        resetFenceState();
        return;
      }
      let resolvedUiType: string = 'card';
      let resolvedTitle: string = '';
      try {
        const uiObj: RawUiJson = JSON.parse(trimmedContent) as RawUiJson;
        const rawUiType: string = uiObj.type !== undefined ? uiObj.type : '';
        if (
          isNextPredictionType(rawUiType) ||
          (rawUiType.trim().length === 0 && uiObj.next !== undefined && uiObj.next.trim().length > 0)
        ) {
          const nextVal: string = parseNextBlock(content);
          if (nextVal.length > 0) {
            result.nextSuggestion = nextVal;
          }
          resetFenceState();
          return;
        }
        if (rawUiType.trim().toLowerCase() === 'options') {
          const parsedGroups: OptionGroup[] = parseOptionsJson(content);
          for (let g: number = 0; g < parsedGroups.length; g++) {
            result.optionGroups.push(parsedGroups[g]);
          }
          resetFenceState();
          return;
        }
        if (rawUiType.trim().length > 0) {
          resolvedUiType = rawUiType.trim().toLowerCase();
        }
        if (uiObj.title !== undefined && uiObj.title.trim().length > 0) {
          resolvedTitle = uiObj.title.trim();
        }
      } catch (err) {
        // Never degrade ```ui into a raw JSON code block
      }
      const uiBlock: MarkdownBlock = new MarkdownBlock();
      uiBlock.type = 'ui_card';
      uiBlock.language = 'ui';
      uiBlock.uiType = resolvedUiType;
      uiBlock.uiPayloadJson = trimmedContent;
      uiBlock.text = resolvedTitle;
      result.blocks.push(uiBlock);

      cleanedLines.push('```ui');
      for (let k: number = 0; k < fenceLines.length; k++) {
        cleanedLines.push(fenceLines[k]);
      }
      cleanedLines.push('```');
      resetFenceState();
      return;
    }

    if (langLower === 'openui') {
      if (!closed) {
        result.blocks.push(buildStreamingPlaceholder('openui'));
        cleanedLines.push('```openui');
        resetFenceState();
        return;
      }
      let openTitle: string = '';
      if (trimmedContent.startsWith('{')) {
        try {
          const openObj: RawUiJson = JSON.parse(trimmedContent) as RawUiJson;
          if (openObj.title !== undefined && openObj.title.trim().length > 0) {
            openTitle = openObj.title.trim();
          }
        } catch (err) {
          // Ignore non-JSON openui payload title extraction
        }
      }
      const openBlock: MarkdownBlock = new MarkdownBlock();
      openBlock.type = 'openui';
      openBlock.language = 'openui';
      openBlock.uiType = 'openui';
      openBlock.uiPayloadJson = trimmedContent;
      openBlock.text = openTitle;
      result.blocks.push(openBlock);

      cleanedLines.push('```openui');
      for (let k: number = 0; k < fenceLines.length; k++) {
        cleanedLines.push(fenceLines[k]);
      }
      cleanedLines.push('```');
      resetFenceState();
      return;
    }

    const fenceDelim: string = openFenceLen > 3 ? '`'.repeat(openFenceLen) : '```';
    const codeBlock: MarkdownBlock = new MarkdownBlock();
    codeBlock.type = 'code';
    codeBlock.language = primaryLang;
    codeBlock.text = content;
    result.blocks.push(codeBlock);

    cleanedLines.push(fenceDelim + fenceLang.trim());
    copyLines.push(fenceDelim + fenceLang.trim());
    for (let k: number = 0; k < fenceLines.length; k++) {
      cleanedLines.push(fenceLines[k]);
      copyLines.push(fenceLines[k]);
    }
    if (closed) {
      cleanedLines.push(fenceDelim);
      copyLines.push(fenceDelim);
    }

    resetFenceState();
  };

  for (let i: number = 0; i < lines.length; i++) {
    const line: string = lines[i];
    const lineEndOffset: number = curCharOffset + line.length + (i + 1 < lines.length ? 1 : 0);
    curCharOffset = lineEndOffset;
    const trimmed: string = line.trim();

    if (inFence) {
      if (isClosingFenceLine(trimmed, fenceChar, openFenceLen)) {
        finalizeFence(true);
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    if (trimmed.length === 0) {
      flushParagraphWithMedia();
      flushQuote(quoteBuf, result.blocks);
      flushListWithMedia();
      cleanedLines.push('');
      copyLines.push('');
      if (i + 1 < lines.length) {
        lastSafeEndOffset = lineEndOffset;
        lastSafeBlocksLen = result.blocks.length;
        lastSafeOptionGroupsLen = result.optionGroups.length;
        lastSafeNextSuggestion = result.nextSuggestion;
        lastSafeCleanedLen = cleanedLines.length;
        lastSafeCopyLen = copyLines.length;
        lastSafeMediaLen = emittedMediaOrder.length;
      }
      continue;
    }

    const firstCode: number = trimmed.charCodeAt(0);

    // Fenced block opening: ``` or ~~~ (including 4+ char nested fences)
    if ((firstCode === 96 && trimmed.startsWith('```')) || (firstCode === 126 && trimmed.startsWith('~~~'))) {
      flushParagraphWithMedia();
      flushQuote(quoteBuf, result.blocks);
      flushListWithMedia();
      inFence = true;
      fenceChar = trimmed.charAt(0);
      openFenceLen = countLeadingFenceChars(trimmed, firstCode);
      fenceLang = trimmed.substring(openFenceLen).trim();
      fenceLines = [];
      continue;
    }

    // Glued trailing special fence at end of prose line (e.g. "正文结尾```ui")
    if (line.indexOf('```') > 0) {
      const gluedIdx: number = findGluedTrailingSpecialFence(line);
      if (gluedIdx > 0) {
        const prefixLine: string = line.substring(0, gluedIdx);
        const fencePart: string = line.substring(gluedIdx).trim();
        flushQuote(quoteBuf, result.blocks);
        flushListWithMedia();
        paragraphBuf.push(prefixLine);
        cleanedLines.push(prefixLine);
        copyLines.push(prefixLine);
        flushParagraphWithMedia();
        inFence = true;
        fenceChar = '`';
        openFenceLen = countLeadingFenceChars(fencePart, 96);
        fenceLang = fencePart.substring(openFenceLen).trim();
        fenceLines = [];
        continue;
      }
    }

    // Standalone markdown image ![alt](url)
    if (firstCode === 33 && trimmed.length > 4 && trimmed.charCodeAt(1) === 91) {
      const standaloneImg: MediaEmbedCandidate | null = tryParseStandaloneMarkdownImage(trimmed);
      if (standaloneImg !== null) {
        flushParagraphWithMedia();
        flushQuote(quoteBuf, result.blocks);
        flushListWithMedia();
        emitMediaBlockIfNew(standaloneImg);
        cleanedLines.push(line);
        copyLines.push(standaloneImg.alt.length > 0 ? standaloneImg.alt : standaloneImg.filename);
        continue;
      }
    }

    // Standalone container artifact path (bare or inline-code wrapped)
    if (
      firstCode === 47 ||
      firstCode === 96 ||
      firstCode === 34 ||
      firstCode === 39 ||
      firstCode === 102 ||
      firstCode === 70
    ) {
      const standalonePath: MediaEmbedCandidate | null = classifyMediaPath(trimmed, true);
      if (standalonePath !== null) {
        flushParagraphWithMedia();
        flushQuote(quoteBuf, result.blocks);
        flushListWithMedia();
        emitMediaBlockIfNew(standalonePath);
        cleanedLines.push(line);
        copyLines.push(standalonePath.filename);
        continue;
      }
    }

    if ((firstCode === 45 || firstCode === 42 || firstCode === 95) && isHorizontalRule(trimmed)) {
      flushParagraphWithMedia();
      flushQuote(quoteBuf, result.blocks);
      flushListWithMedia();
      const hrBlock: MarkdownBlock = new MarkdownBlock();
      hrBlock.type = 'hr';
      result.blocks.push(hrBlock);
      cleanedLines.push(line);
      copyLines.push(line);
      continue;
    }

    if (firstCode === 35) {
      const headingLevel: number = countHeadingLevel(trimmed);
      if (headingLevel > 0) {
        flushParagraphWithMedia();
        flushQuote(quoteBuf, result.blocks);
        flushListWithMedia();
        const hBlock: MarkdownBlock = new MarkdownBlock();
        hBlock.type = 'heading';
        hBlock.level = headingLevel > 3 ? 3 : headingLevel;
        hBlock.text = trimmed.substring(headingLevel + 1).trim();
        result.blocks.push(hBlock);
        cleanedLines.push(line);
        copyLines.push(line);
        continue;
      }
    }

    // GFM table detection: header line with '|' followed by separator line |---|---|
    if (i + 1 < lines.length && trimmed.indexOf('|') >= 0 && isTableSeparatorLine(lines[i + 1])) {
      const headers: string[] = splitTableRow(line);
      if (headers.length > 0) {
        flushParagraphWithMedia();
        flushQuote(quoteBuf, result.blocks);
        flushListWithMedia();
        cleanedLines.push(line);
        copyLines.push(line);
        i += 1;
        curCharOffset += lines[i].length + (i + 1 < lines.length ? 1 : 0);
        cleanedLines.push(lines[i]);
        copyLines.push(lines[i]);

        const rows: string[][] = [];
        while (i + 1 < lines.length) {
          const nextLine: string = lines[i + 1];
          const nextTrimmed: string = nextLine.trim();
          if (
            nextTrimmed.length === 0 ||
            nextTrimmed.indexOf('|') < 0 ||
            nextTrimmed.startsWith('```') ||
            nextTrimmed.startsWith('~~~') ||
            countHeadingLevel(nextTrimmed) > 0 ||
            isHorizontalRule(nextTrimmed)
          ) {
            break;
          }
          i += 1;
          curCharOffset += nextLine.length + (i + 1 < lines.length ? 1 : 0);
          cleanedLines.push(nextLine);
          copyLines.push(nextLine);
          const rawCells: string[] = splitTableRow(nextLine);
          const normalizedRow: string[] = [];
          for (let c: number = 0; c < headers.length; c++) {
            normalizedRow.push(c < rawCells.length ? rawCells[c] : '');
          }
          rows.push(normalizedRow);
        }

        const tableBlock: MarkdownBlock = new MarkdownBlock();
        tableBlock.type = 'table';
        tableBlock.tableHeaders = headers;
        tableBlock.tableRows = rows;
        tableBlock.text = headers.join(' | ');
        result.blocks.push(tableBlock);
        continue;
      }
    }

    if (firstCode === 62) {
      flushParagraphWithMedia();
      flushListWithMedia();
      let qText: string = trimmed.substring(1);
      if (qText.startsWith(' ')) {
        qText = qText.substring(1);
      }
      quoteBuf.push(qText);
      cleanedLines.push(line);
      copyLines.push(line);
      continue;
    }

    if ((firstCode === 45 || firstCode === 42 || firstCode === 43) && isUnorderedListLine(trimmed)) {
      flushParagraphWithMedia();
      flushQuote(quoteBuf, result.blocks);
      if (listBuf.length > 0 && listOrdered) {
        flushListWithMedia();
      }
      listOrdered = false;
      listStartNumber = 1;
      listBuf.push(stripListPrefix(trimmed));
      cleanedLines.push(line);
      copyLines.push(line);
      continue;
    }

    if (firstCode >= 48 && firstCode <= 57 && isOrderedListLine(trimmed)) {
      flushParagraphWithMedia();
      flushQuote(quoteBuf, result.blocks);
      if (listBuf.length > 0 && !listOrdered) {
        flushListWithMedia();
      }
      if (listBuf.length === 0) {
        listOrdered = true;
        listStartNumber = extractOrderedListNumber(trimmed);
      }
      listBuf.push(stripListPrefix(trimmed));
      cleanedLines.push(line);
      copyLines.push(line);
      continue;
    }

    flushQuote(quoteBuf, result.blocks);
    flushListWithMedia();
    paragraphBuf.push(line);
    cleanedLines.push(line);
    copyLines.push(line);
  }

  if (inFence) {
    finalizeFence(false);
  }
  flushParagraphWithMedia();
  flushQuote(quoteBuf, result.blocks);
  flushListWithMedia();

  const tailCleaned: string = cleanedLines.join('\n');
  const fullCleaned: string = hasBaseCleanedPrefix
    ? (cleanedLines.length > 0 ? (baseCleanedPrefix + '\n' + tailCleaned) : baseCleanedPrefix)
    : tailCleaned;
  const tailCopy: string = copyLines.join('\n');
  const fullCopy: string = hasBaseCopyPrefix
    ? (copyLines.length > 0 ? (baseCopyPrefix + '\n' + tailCopy) : baseCopyPrefix)
    : tailCopy;

  result.cleanedMarkdown = fullCleaned.trim();
  result.copyableMarkdown = fullCopy.trim();

  if (lastSafeEndOffset > 0 && lastSafeEndOffset < normalized.length) {
    const nextCp: StreamParseCheckpoint = new StreamParseCheckpoint();
    nextCp.prefix = normalized.substring(0, lastSafeEndOffset);
    nextCp.lastFullLen = normalized.length;
    nextCp.blocks = result.blocks.slice(0, lastSafeBlocksLen);
    nextCp.optionGroups = result.optionGroups.slice(0, lastSafeOptionGroupsLen);
    nextCp.nextSuggestion = lastSafeNextSuggestion;
    if (lastSafeCleanedLen > 0) {
      const segCleaned: string = cleanedLines.slice(0, lastSafeCleanedLen).join('\n');
      nextCp.cleanedPrefix = hasBaseCleanedPrefix ? (baseCleanedPrefix + '\n' + segCleaned) : segCleaned;
      nextCp.hasCleanedPrefix = true;
    } else {
      nextCp.cleanedPrefix = baseCleanedPrefix;
      nextCp.hasCleanedPrefix = hasBaseCleanedPrefix;
    }
    if (lastSafeCopyLen > 0) {
      const segCopy: string = copyLines.slice(0, lastSafeCopyLen).join('\n');
      nextCp.copyPrefix = hasBaseCopyPrefix ? (baseCopyPrefix + '\n' + segCopy) : segCopy;
      nextCp.hasCopyPrefix = true;
    } else {
      nextCp.copyPrefix = baseCopyPrefix;
      nextCp.hasCopyPrefix = hasBaseCopyPrefix;
    }
    nextCp.emittedMediaUrls = emittedMediaOrder.slice(0, lastSafeMediaLen);
    if (matchedCpIdx >= 0 && matchedCpIdx < streamCheckpoints.length) {
      streamCheckpoints[matchedCpIdx] = nextCp;
    } else {
      streamCheckpoints.push(nextCp);
      if (streamCheckpoints.length > STREAM_CHECKPOINT_SLOTS) {
        streamCheckpoints.shift();
      }
    }
  }

  return result;
}
