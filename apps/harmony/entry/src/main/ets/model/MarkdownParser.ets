import { MarkdownBlock, OptionGroup, OptionItem } from './Models';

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

function flushList(items: string[], blocks: MarkdownBlock[]): void {
  if (items.length === 0) {
    return;
  }
  const block: MarkdownBlock = new MarkdownBlock();
  block.type = 'list';
  block.items = items.slice();
  block.text = items.join('\n');
  items.length = 0;
  blocks.push(block);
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

  let inFence: boolean = false;
  let fenceChar: string = '';
  let fenceLang: string = '';
  let fenceLines: string[] = [];

  const finalizeFence = (closed: boolean): void => {
    const langLower: string = fenceLang.trim().toLowerCase();
    const content: string = fenceLines.join('\n');

    if (langLower === 'options') {
      if (closed) {
        const parsedGroups: OptionGroup[] = parseOptionsJson(content);
        for (let g: number = 0; g < parsedGroups.length; g++) {
          result.optionGroups.push(parsedGroups[g]);
        }
      }
      fenceLines = [];
      inFence = false;
      fenceChar = '';
      fenceLang = '';
      return;
    }

    if (langLower === 'next') {
      if (closed) {
        const nextVal: string = parseNextBlock(content);
        if (nextVal.length > 0) {
          result.nextSuggestion = nextVal;
        }
      }
      fenceLines = [];
      inFence = false;
      fenceChar = '';
      fenceLang = '';
      return;
    }

    if (langLower === 'ui') {
      if (closed) {
        try {
          const uiObj: RawUiJson = JSON.parse(content.trim()) as RawUiJson;
          if (uiObj.type === 'next') {
            const nextVal: string = parseNextBlock(content);
            if (nextVal.length > 0) {
              result.nextSuggestion = nextVal;
            }
            fenceLines = [];
            inFence = false;
            fenceChar = '';
            fenceLang = '';
            return;
          }
          if (uiObj.type === 'options') {
            const parsedGroups: OptionGroup[] = parseOptionsJson(content);
            for (let g: number = 0; g < parsedGroups.length; g++) {
              result.optionGroups.push(parsedGroups[g]);
            }
            fenceLines = [];
            inFence = false;
            fenceChar = '';
            fenceLang = '';
            return;
          }
        } catch (err) {
          // Fall through and render as code block if not valid special UI JSON
        }
      } else {
        // Streaming partial ui block: hold off displaying raw JSON if it looks like next/options
        const trimContent: string = content.trim();
        if (trimContent.includes('"type"') && (trimContent.includes('"next"') || trimContent.includes('"options"'))) {
          fenceLines = [];
          inFence = false;
          fenceChar = '';
          fenceLang = '';
          return;
        }
      }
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

    fenceLines = [];
    inFence = false;
    fenceChar = '';
    fenceLang = '';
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
      flushList(listBuf, result.blocks);
      inFence = true;
      fenceChar = trimmed.charAt(0);
      fenceLang = trimmed.substring(3).trim();
      fenceLines = [];
      continue;
    }

    if (trimmed.length === 0) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, result.blocks);
      cleanedLines.push('');
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, result.blocks);
      continue;
    }

    const headingLevel: number = countHeadingLevel(trimmed);
    if (headingLevel > 0) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      flushList(listBuf, result.blocks);
      const hBlock: MarkdownBlock = new MarkdownBlock();
      hBlock.type = 'heading';
      hBlock.level = headingLevel > 3 ? 3 : headingLevel;
      hBlock.text = trimmed.substring(headingLevel + 1).trim();
      result.blocks.push(hBlock);
      cleanedLines.push(line);
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushParagraph(paragraphBuf, result.blocks);
      flushList(listBuf, result.blocks);
      let qText: string = trimmed.substring(1);
      if (qText.startsWith(' ')) {
        qText = qText.substring(1);
      }
      quoteBuf.push(qText);
      cleanedLines.push(line);
      continue;
    }

    if (isUnorderedListLine(trimmed) || isOrderedListLine(trimmed)) {
      flushParagraph(paragraphBuf, result.blocks);
      flushQuote(quoteBuf, result.blocks);
      listBuf.push(stripListPrefix(trimmed));
      cleanedLines.push(line);
      continue;
    }

    flushQuote(quoteBuf, result.blocks);
    flushList(listBuf, result.blocks);
    paragraphBuf.push(line);
    cleanedLines.push(line);
  }

  if (inFence) {
    finalizeFence(false);
  }
  flushParagraph(paragraphBuf, result.blocks);
  flushQuote(quoteBuf, result.blocks);
  flushList(listBuf, result.blocks);

  result.cleanedMarkdown = cleanedLines.join('\n').trim();
  return result;
}
