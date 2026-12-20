/**
 * OCV5-421: split a streaming answer into top-level Markdown chunks so finished blocks stop
 * being re-parsed on every streamed delta (react-markdown + highlight + KaTeX on the whole
 * text each notify made long answers O(n²) on the main thread).
 *
 * A cut is only made at a blank line that ends a top-level block for good:
 * - outside fenced code and outside display math (`$$ … $$`, `\[ … \]`), where "outside" must hold
 *   both when inline code is skipped and when it is not (see splitLiveMarkdown);
 * - the next line is complete and starts a new block that cannot continue the previous one
 *   (not indented, not a list item, not a table row, not a blockquote line, not a definition,
 *   not a math opener).
 * Then rendering the chunks one after another yields the same block sequence as rendering the
 * whole text.
 *
 * Stability: whether a cut is made before a line depends only on the text up to the end of that
 * line — never on the total length or on anything that arrives later. So once a chunk is emitted
 * it keeps its exact string as the text grows, and nothing that is already mounted moves to
 * another chunk (rich blocks such as option cards keep their state).
 *
 * Footnotes / link reference definitions resolve across the whole document; `hasMarkdownDefinitions`
 * lets the caller fall back to a single render once streaming has ended.
 */
export const LIVE_CHUNK_MIN_CHARS = 1200;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const NOT_A_FRESH_BLOCK = /^(?:\s|[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|\||>|\[[^\]]*\]:|\$\$|\\\[)/;
const DEFINITIONS = /^ {0,3}\[[^\]\n]+\]:/m;
/** Stateful rich blocks (user choices, iframes, collapsible details): must never be remounted by a
 * re-partition. Matched anywhere (inside quotes, list items, any indent) on purpose: a false positive
 * only keeps chunks. */
const DET_HEAD = "<details(?:\\s[^<>]*)?>(?:[ \\t]*(?:\\r?\\n|$)|[ \\t]*<summary\\b)";
const STATEFUL_BLOCK = new RegExp(`(?:\`{3,}|~{3,})\\s*(?:options|ui|openui|html|htmlpreview)\\b|(?:^|\\n)[ \\t>]*${DET_HEAD}`, "i");
const DETAILS_OPEN = new RegExp(`^(?: {0,3}(?:>[ \\t]?)*)? {0,3}${DET_HEAD}`, "i");
const DETAILS_CLOSE = /<\/details\s*>/gi;

export function hasMarkdownDefinitions(text: string): boolean {
  return DEFINITIONS.test(text);
}

/** Whether `text` holds a stateful rich block (option card, Intelligent UI, HTML preview, `<details>`). */
export function hasStatefulBlock(text: string): boolean {
  return STATEFUL_BLOCK.test(text);
}

/**
 * Removes inline code from one line, continuing a code span left open by earlier lines of the same
 * paragraph (`tick` = length of the open backtick run, 0 = none). Returns the text outside code
 * and the run still open at the end of the line.
 */
function outsideInlineCode(line: string, tick: number): [string, number] {
  let bare = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      if (!tick) bare += line[i];
      i++;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] === "`") j++;
    const run = j - i;
    if (!tick) tick = run;
    else if (run === tick) tick = 0;
    i = j;
  }
  return [bare, tick];
}

// [dollarMath, bracketMath, detailsDepth]
type BlockState = [boolean, boolean, number];
const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;

function stepBlockState(s: BlockState, bare: string): void {
  if (count(bare, /\$\$/g) & 1) s[0] = !s[0];
  if (!s[0]) {
    const o = count(bare, /\\\[/g);
    const c = count(bare, /\\\]/g);
    if (!s[1] && o > c) s[1] = true;
    else if (s[1] && c > 0 && c >= o) s[1] = false;
  }
  if (!s[0] && !s[1]) {
    if (DETAILS_OPEN.test(bare)) s[2] += 1;
    const dc = count(bare, DETAILS_CLOSE);
    if (dc) s[2] = Math.max(0, s[2] - dc);
  }
}

function canCutBefore(
  inBlock: boolean,
  line: string,
  prevBlank: boolean,
  sawContent: boolean,
): boolean {
  return !inBlock && prevBlank && sawContent && line.trim() !== "" && !NOT_A_FRESH_BLOCK.test(line);
}

export function splitLiveMarkdown(text: string, minChars = LIVE_CHUNK_MIN_CHARS): string[] {
  if (text.length <= minChars) return [text];
  const out: string[] = [];
  let chunkStart = 0;
  let fence: string | null = null;
  const wc: BlockState = [false, false, 0];
  const rw: BlockState = [false, false, 0];
  let pos = 0;
  let prevBlank = false;
  let sawContent = false;
  let codeTick = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) break;
    const line = text.slice(pos, nl);
    const blank = line.trim() === "";
    const inMath = wc[0] || wc[1] || rw[0] || rw[1];
    const inBlock = Boolean(fence || inMath || wc[2] || rw[2]);
    if (pos - chunkStart >= minChars && canCutBefore(inBlock, line, prevBlank, sawContent)) {
      out.push(text.slice(chunkStart, pos));
      chunkStart = pos;
    }
    const fm = FENCE_OPEN.exec(line);
    if (fence) {
      if (fm?.[1].startsWith(fence) && line.trim() === fm[1]) fence = null;
    } else if (!inMath && fm) {
      fence = fm[1];
    } else if (blank) {
      codeTick = 0;
    } else {
      let bare: string;
      [bare, codeTick] = outsideInlineCode(line, codeTick);
      stepBlockState(wc, bare);
      stepBlockState(rw, line);
    }
    if (!blank) sawContent = true;
    prevBlank = blank;
    pos = nl + 1;
  }
  out.push(text.slice(chunkStart));
  return out;
}

export interface LiveMarkdownFrame {
  readonly text: string;
  readonly chunks: readonly string[];
}

/** A cut starts on a complete, non-blank line outside all blocks. The preceding blank
 * reset codeTick, so rescanning from that line needs no state from earlier chunks.
 * Only an exact append preserves this guarantee (e.g. a live gap can shrink the head). */
export function splitLiveMarkdownFrame(text: string, previous: LiveMarkdownFrame | null): LiveMarkdownFrame {
  if (previous?.text === text) return previous;
  if (!previous || previous.chunks.length < 2 || text.slice(0, previous.text.length) !== previous.text) {
    return { text, chunks: splitLiveMarkdown(text) };
  }
  // Reuse the cuts, not the old slices: retaining those can pin a whole earlier string per chunk.
  const finished: string[] = [];
  let start = 0;
  for (let i = 0; i < previous.chunks.length - 1; i++) {
    const end = start + previous.chunks[i].length;
    finished.push(text.slice(start, end));
    start = end;
  }
  return { text, chunks: finished.concat(splitLiveMarkdown(text.slice(start))) };
}
