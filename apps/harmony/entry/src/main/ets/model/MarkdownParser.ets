import { InlineSpan, MarkdownBlock, OptionGroup, OptionItem } from './Models';

export class ParsedAssistant {
  cleanedMarkdown: string = '';
  blocks: MarkdownBlock[] = [];
  optionGroups: OptionGroup[] = [];
  nextSuggestion: string = '';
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
  question?: string;
  title?: string;
  multi?: boolean;
  multiSelect?: boolean;
  options?: Array<RawOptionEntry | string>;
  questions?: RawOptionGroupJson[];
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

  while (i < len) {
    const ch: string = text.charAt(i);

    // Backslash escape for markdown punctuation
    if (ch === '\\' && i + 1 < len && isEscapableMarkdownChar(text.charAt(i + 1))) {
      pushInlineSpan(out, text.charAt(i + 1), bold, italic, strike, false, linkUrl);
      i += 2;
      continue;
    }

    // Inline code `code`
    if (ch === '`') {
      const closeTick: number = text.indexOf('`', i + 1);
      if (closeTick > i + 1) {
        const codeText: string = text.substring(i + 1, closeTick);
        pushInlineSpan(out, codeText, bold, italic, strike, true, linkUrl);
        i = closeTick + 1;
        continue;
      }
    }

    // Markdown link [label](url)
    if (ch === '[' && linkUrl.length === 0) {
      const closeBracket: number = findClosingBracket(text, i);
      if (closeBracket > i + 1 && closeBracket + 1 < len && text.charAt(closeBracket + 1) === '(') {
        const closeParen: number = findClosingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label: string = text.substring(i + 1, closeBracket);
          const targetUrl: string = text.substring(closeBracket + 2, closeParen).trim();
          if (targetUrl.length > 0) {
            if (depth < 3) {
              scanInlineSpans(label, bold, italic, strike, targetUrl, depth + 1, out);
            } else {
              pushInlineSpan(out, label, bold, italic, strike, false, targetUrl);
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bare https:// or http:// link
    if (
      linkUrl.length === 0 &&
      ch === 'h' &&
      (startsWithAt(text, i, 'https://') || startsWithAt(text, i, 'http://'))
    ) {
      let end: number = i;
      while (end < len && !isUrlStopChar(text.charAt(end))) {
        end++;
      }
      const cleanUrl: string = trimTrailingUrlPunct(text.substring(i, end));
      if (cleanUrl.length > 8) {
        pushInlineSpan(out, cleanUrl, bold, italic, strike, false, cleanUrl);
        i += cleanUrl.length;
        continue;
      }
    }

    // Bold + italic ***text***
    if (
      ch === '*' &&
      startsWithAt(text, i, '***') &&
      i + 3 < len &&
      text.charAt(i + 3) !== ' ' &&
      text.charAt(i + 3) !== '\n'
    ) {
      const closeTriple: number = text.indexOf('***', i + 3);
      if (closeTriple > i + 3) {
        const inner: string = text.substring(i + 3, closeTriple);
        if (depth < 3) {
          scanInlineSpans(inner, true, true, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, true, true, strike, false, linkUrl);
        }
        i = closeTriple + 3;
        continue;
      }
    }

    // Bold **text**
    if (
      ch === '*' &&
      startsWithAt(text, i, '**') &&
      i + 2 < len &&
      text.charAt(i + 2) !== ' ' &&
      text.charAt(i + 2) !== '\n' &&
      text.charAt(i + 2) !== '*'
    ) {
      const closeBold: number = text.indexOf('**', i + 2);
      if (closeBold > i + 2) {
        const inner: string = text.substring(i + 2, closeBold);
        if (depth < 3) {
          scanInlineSpans(inner, true, italic, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, true, italic, strike, false, linkUrl);
        }
        i = closeBold + 2;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (
      ch === '~' &&
      startsWithAt(text, i, '~~') &&
      i + 2 < len &&
      text.charAt(i + 2) !== ' ' &&
      text.charAt(i + 2) !== '\n'
    ) {
      const closeStrike: number = text.indexOf('~~', i + 2);
      if (closeStrike > i + 2) {
        const inner: string = text.substring(i + 2, closeStrike);
        if (depth < 3) {
          scanInlineSpans(inner, bold, italic, true, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, bold, italic, true, false, linkUrl);
        }
        i = closeStrike + 2;
        continue;
      }
    }

    // Italic *text*
    if (
      ch === '*' &&
      i + 1 < len &&
      text.charAt(i + 1) !== '*' &&
      text.charAt(i + 1) !== ' ' &&
      text.charAt(i + 1) !== '\t' &&
      text.charAt(i + 1) !== '\n'
    ) {
      const closeStar: number = findSingleStarClose(text, i + 1);
      if (closeStar > i + 1) {
        const inner: string = text.substring(i + 1, closeStar);
        if (depth < 3) {
          scanInlineSpans(inner, bold, true, strike, linkUrl, depth + 1, out);
        } else {
          pushInlineSpan(out, inner, bold, true, strike, false, linkUrl);
        }
        i = closeStar + 1;
        continue;
      }
    }

    pushInlineSpan(out, ch, bold, italic, strike, false, linkUrl);
    i += 1;
  }
}

export function parseInlineSpans(text: string): InlineSpan[] {
  const out: InlineSpan[] = [];
  if (text.length === 0) {
    return out;
  }
  scanInlineSpans(text, false, false, false, '', 0, out);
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
  if (!trimmed.includes('|')) {
    return [];
  }
  let work: string = trimmed;
  if (work.startsWith('|')) {
    work = work.substring(1);
  }
  if (work.endsWith('|') && (work.length < 2 || work.charAt(work.length - 2) !== '\\')) {
    work = work.substring(0, work.length - 1);
  }
  const cells: string[] = [];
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

export function parseAssistantMarkdown(rawText: string): ParsedAssistant {
  const result: ParsedAssistant = new ParsedAssistant();
  if (rawText.length === 0) {
    return result;
  }

  const normalized: string = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines: string[] = normalized.split('\n');
  const cleanedLines: string[] = [];

  const paragraphBuf: string[] = [];
  const quoteBuf: string[] = [];
  const listBuf: string[] = [];
  let listOrdered: boolean = false;
  let listStartNumber: number = 1;

  let inFence: boolean = false;
  let fenceChar: string = '';
  let fenceLang: string = '';
  let fenceLines: string[] = [];

  const resetFenceState = (): void => {
    fenceLines = [];
    inFence = false;
    fenceChar = '';
    fenceLang = '';
  };

  const finalizeFence = (closed: boolean): void => {
    const langLower: string = fenceLang.trim().toLowerCase();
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
        if (uiObj.type === 'next') {
          const nextVal: string = parseNextBlock(content);
          if (nextVal.length > 0) {
            result.nextSuggestion = nextVal;
          }
          resetFenceState();
          return;
        }
        if (uiObj.type === 'options') {
          const parsedGroups: OptionGroup[] = parseOptionsJson(content);
          for (let g: number = 0; g < parsedGroups.length; g++) {
            result.optionGroups.push(parsedGroups[g]);
          }
          resetFenceState();
          return;
        }
        if (uiObj.type !== undefined && uiObj.type.trim().length > 0) {
          resolvedUiType = uiObj.type.trim().toLowerCase();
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

    const codeBlock: MarkdownBlock = new MarkdownBlock();
    codeBlock.type = 'code';
    codeBlock.language = fenceLang.trim();
    codeBlock.text = content;
    result.blocks.push(codeBlock);

    cleanedLines.push('```' + fenceLang.trim());
    for (let k: number = 0; k < fenceLines.length; k++) {
      cleanedLines.push(fenceLines[k]);
    }
    if (closed) {
      cleanedLines.push('```');
    }

    resetFenceState();
  };

  for (let i: number = 0; i < lines.length; i++) {
    const line: string = lines[i];
    const trimmed: string = line.trim();

    if (inFence) {
      if (
        (fenceChar === '`' && trimmed.startsWith('```') && trimmed.replace(/`/g, '').length === 0) ||
        (fenceChar === '~' && trimmed.startsWith('~~~') && trimmed.replace(/~/g, '').length === 0)
      ) {
        finalizeFence(true);
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      inFence = true;
      fenceChar = trimmed.charAt(0);
      fenceLang = trimmed.substring(3).trim();
      fenceLines = [];
      continue;
    }

    if (trimmed.length === 0) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      cleanedLines.push('');
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      const hrBlock: MarkdownBlock = new MarkdownBlock();
      hrBlock.type = 'hr';
      result.blocks.push(hrBlock);
      cleanedLines.push(line);
      continue;
    }

    const headingLevel: number = countHeadingLevel(trimmed);
    if (headingLevel > 0) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      const hBlock: MarkdownBlock = new MarkdownBlock();
      hBlock.type = 'heading';
      hBlock.level = headingLevel > 3 ? 3 : headingLevel;
      hBlock.text = trimmed.substring(headingLevel + 1).trim();
      result.blocks.push(hBlock);
      cleanedLines.push(line);
      continue;
    }

    // GFM table detection: header line with '|' followed by separator line |---|---|
    if (i + 1 < lines.length && trimmed.includes('|') && isTableSeparatorLine(lines[i + 1])) {
      const headers: string[] = splitTableRow(line);
      if (headers.length > 0) {
        flushParagraph(paragraphBuf, result.blocks);
        flushQuote(quoteBuf, result.blocks);
        flushList(listBuf, listOrdered, listStartNumber, result.blocks);
        cleanedLines.push(line);
        i += 1;
        cleanedLines.push(lines[i]);

        const rows: string[][] = [];
        while (i + 1 < lines.length) {
          const nextLine: string = lines[i + 1];
          const nextTrimmed: string = nextLine.trim();
          if (
            nextTrimmed.length === 0 ||
            !nextTrimmed.includes('|') ||
            nextTrimmed.startsWith('```') ||
            nextTrimmed.startsWith('~~~') ||
            countHeadingLevel(nextTrimmed) > 0 ||
            isHorizontalRule(nextTrimmed)
          ) {
            break;
          }
          i += 1;
          cleanedLines.push(nextLine);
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

    if (trimmed.startsWith('>')) {
      flushParagraph(paragraphBuf, result.blocks);
      flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      let qText: string = trimmed.substring(1);
      if (qText.startsWith(' ')) {
        qText = qText.substring(1);
      }
      quoteBuf.push(qText);
      cleanedLines.push(line);
      continue;
    }

    if (isUnorderedListLine(trimmed)) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      if (listBuf.length > 0 && listOrdered) {
        flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      }
      listOrdered = false;
      listStartNumber = 1;
      listBuf.push(stripListPrefix(trimmed));
      cleanedLines.push(line);
      continue;
    }

    if (isOrderedListLine(trimmed)) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      if (listBuf.length > 0 && !listOrdered) {
        flushList(listBuf, listOrdered, listStartNumber, result.blocks);
      }
      if (listBuf.length === 0) {
        listOrdered = true;
        listStartNumber = extractOrderedListNumber(trimmed);
      }
      listBuf.push(stripListPrefix(trimmed));
      cleanedLines.push(line);
      continue;
    }

    flushQuote(quoteBuf, result.blocks);
    flushList(listBuf, listOrdered, listStartNumber, result.blocks);
    paragraphBuf.push(line);
    cleanedLines.push(line);
  }

  if (inFence) {
    finalizeFence(false);
  }
  flushParagraph(paragraphBuf, result.blocks);
  flushQuote(quoteBuf, result.blocks);
  flushList(listBuf, listOrdered, listStartNumber, result.blocks);

  result.cleanedMarkdown = cleanedLines.join('\n').trim();
  return result;
}
