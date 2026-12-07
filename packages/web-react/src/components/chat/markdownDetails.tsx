/** 安全白名单 `<details>` / `<summary>` 折叠抽屉（OCV5-941）：禁 `rehype-raw`，仅在代码外改写哨兵并组装受控组件。 */
import { ChevronRight } from "lucide-react";
import { createContext, useCallback, useContext, useMemo, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type MouseEvent } from "react";
import { cn } from "../../lib/utils";

export type DetailsHastNode = { type?: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: DetailsHastNode[] };

/** 仅把独立的 `<br>` / `<br/>` 转为 br 元素，其余原始 HTML 仍按纯文本转义（OCV5-421）。 */
export function rehypeBareBreaks() {
  const walk = (node: DetailsHastNode): void => {
    node.children?.forEach((child, i) => {
      if (child.type === "raw" && /^<br\s*\/?>$/i.test((child.value ?? "").trim())) {
        node.children![i] = { type: "element", tagName: "br", properties: {}, children: [] };
      } else walk(child);
    });
  };
  return (tree: DetailsHastNode) => walk(tree);
}

const FAST_DETAILS_HINT_RE = /<details[\s>]/i;
const FENCE_LINE_RE = /^(?: {0,3}(?:>[ \t]?)*) {0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const DETAILS_TAG_RE = /<details(\s+[^<>]*?)?>/gi;
const SUMMARY_AFTER_DETAILS_RE = /^(?:[ \t]*\r?\n(?: {0,3}(?:>[ \t]?)*)?)*[ \t]*<summary(\s+[^<>]*?)?>/i;
const STREAMING_BARE_TAIL_RE = /^[ \t]*(?:<(?:s(?:u(?:m(?:m(?:a(?:r(?:y[^>\r\n]*)?)?)?)?)?)?)?)?$/i;

function scanParagraphInlineCode(source: string, from: number, to: number, spans: Array<[number, number]>): void {
  const slice = source.slice(from, to);
  for (let i = 0; i < slice.length; ) {
    if (slice[i] !== "`") { i++; continue; }
    let j = i;
    while (j < slice.length && slice[j] === "`") j++;
    const tickLen = j - i;
    let closedEnd = -1;
    for (let k = j; k < slice.length; ) {
      if (slice[k] !== "`") { k++; continue; }
      let m = k;
      while (m < slice.length && slice[m] === "`") m++;
      if (m - k === tickLen) { closedEnd = m; break; }
      k = m;
    }
    if (closedEnd >= 0) { spans.push([from + i, from + closedEnd]); i = closedEnd; } else i = j;
  }
}

function collectProtectedSpans(source: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let fenceChar = "";
  let fenceLen = 0;
  let fenceStart = -1;
  let paraStart = 0;
  for (let pos = 0; pos < source.length; ) {
    const nl = source.indexOf("\n", pos);
    const rawLine = source.slice(pos, nl < 0 ? source.length : nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const nextPos = nl < 0 ? source.length : nl + 1;
    if (fenceStart >= 0) {
      const m = FENCE_LINE_RE.exec(line);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && m[2].trim() === "") {
        spans.push([fenceStart, nextPos]);
        fenceStart = -1;
        paraStart = nextPos;
      }
    } else if (line.replace(/^(?: {0,3}(?:>[ \t]?)*)/, "").trim() === "") {
      if (pos > paraStart) scanParagraphInlineCode(source, paraStart, pos, spans);
      paraStart = nextPos;
    } else {
      const m = FENCE_LINE_RE.exec(line);
      if (m && (m[1][0] === "~" || !m[2].includes("`"))) {
        if (pos > paraStart) scanParagraphInlineCode(source, paraStart, pos, spans);
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        fenceStart = pos;
      }
    }
    pos = nextPos;
  }
  if (fenceStart >= 0) spans.push([fenceStart, source.length]);
  else if (source.length > paraStart) scanParagraphInlineCode(source, paraStart, source.length, spans);
  return spans;
}

function isInSpans(spans: ReadonlyArray<readonly [number, number]>, pos: number): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [s, e] = spans[mid]!;
    if (pos < s) hi = mid - 1;
    else if (pos >= e) lo = mid + 1;
    else return true;
  }
  return false;
}

function parseDetailsOpenAttr(attrRaw: string | undefined): boolean {
  if (!attrRaw || !/(?:^|\s)open(?:\s*=|\s|$)/i.test(attrRaw)) return false;
  return !/(?:^|\s)open\s*=\s*["']?false["']?(?=\s|$)/i.test(attrRaw);
}

function isValidNestedOpener(source: string, openIdx: number, tagLen: number): boolean {
  const lineStart = source.lastIndexOf("\n", openIdx - 1) + 1;
  if (!/^(?: {0,3}(?:>[ \t]?)*)? {0,3}$/.test(source.slice(lineStart, openIdx))) return false;
  const after = source.slice(openIdx + tagLen);
  return /^[ \t]*(?:\r?\n|$)/.test(after) || SUMMARY_AFTER_DETAILS_RE.test(after);
}

function findSummaryClose(source: string, spans: ReadonlyArray<readonly [number, number]>, from: number) {
  const re = /<\/summary\s*>|<\/?details(?:\s+[^<>]*?)?>/gi;
  re.lastIndex = from;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    if (isInSpans(spans, m.index)) continue;
    return /^<\/summary/i.test(m[0]) ? { start: m.index, end: m.index + m[0].length } : null;
  }
  return null;
}

function findMatchingDetailsClose(source: string, spans: ReadonlyArray<readonly [number, number]>, from: number, allowEof: boolean) {
  const re = /<\/?details(?:\s+[^<>]*?)?>/gi;
  re.lastIndex = from;
  let depth = 1;
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    if (isInSpans(spans, m.index)) continue;
    if (m[0].startsWith("</")) {
      if (--depth === 0) return { closeStart: m.index, closeEnd: m.index + m[0].length };
    } else if (isValidNestedOpener(source, m.index, m[0].length)) depth++;
  }
  return allowEof ? { closeStart: source.length, closeEnd: source.length } : null;
}

function sanitizeSummaryMarkdown(raw: string, bqPrefix: string): string {
  const cleaned = raw
    .split(/\r?\n/)
    .map((line, idx) => (idx > 0 && bqPrefix ? line.replace(/^(?: {0,3}(?:>[ \t]?)+)/, "").trim() : line.trim()))
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!cleaned) return "展开详情";
  return cleaned.replace(/^#{1,6}\s+/, "").replace(/^(\d+)([.)])\s+/, "$1\\$2 ").replace(/^([-*+])\s+/, "\\$1 ").replace(/^>\s?/, "\\> ") || "展开详情";
}

function stripTrailingQuoteBlankLines(rawBody: string): string {
  let end = rawBody.length;
  while (end > 0) {
    const nl = rawBody.lastIndexOf("\n", end - 1);
    if (nl < 0) break;
    if (!/^[ \t]*(?:>[ \t]?)*$/.test(rawBody.slice(nl + 1, end))) break;
    end = nl > 0 && rawBody.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
  }
  return end === rawBody.length ? rawBody : rawBody.slice(0, end);
}

function normalizeBodySegment(rawBody: string, linePrefix: string): string {
  const trimmedEnd = stripTrailingQuoteBlankLines(rawBody);
  if (!trimmedEnd.trim()) return "";
  return /^[ \t]*\r?\n/.test(trimmedEnd) ? trimmedEnd.replace(/^(?:[ \t]*\r?\n)+/, "") : `${linePrefix}${trimmedEnd.trimStart()}`;
}

type MatchedDetailsSlice = { summary: string; body: string; nextCursor: number; replaceStart: number; linePrefix: string; blankSep: string; isOpen: boolean };

function resolveLineContext(source: string, openIdx: number, cursor: number) {
  const lineStart = source.lastIndexOf("\n", openIdx - 1) + 1;
  const sameLine = lineStart < cursor;
  const lineLead = sameLine ? source.slice(cursor, openIdx) : source.slice(lineStart, openIdx);
  if (!(sameLine ? /^[ \t]*$/.test(lineLead) : /^(?: {0,3}(?:>[ \t]?)*)? {0,3}$/.test(lineLead))) return null;
  const fullLead = sameLine ? (/^(?: {0,3}(?:>[ \t]?)*)? {0,3}/.exec(source.slice(lineStart))?.[0] ?? "") : lineLead;
  const bqPrefix = /^(?: {0,3}(?:>[ \t]?)+)/.exec(fullLead)?.[0] ?? "";
  return { replaceStart: sameLine ? openIdx : lineStart, linePrefix: fullLead, bqPrefix, blankSep: bqPrefix ? bqPrefix.replace(/[ \t]+$/, "") : "" };
}

function matchDetailsPayload(source: string, spans: ReadonlyArray<readonly [number, number]>, afterOpen: number, linePrefix: string, bqPrefix: string, live: boolean) {
  const rest = source.slice(afterOpen);
  const sumMatch = SUMMARY_AFTER_DETAILS_RE.exec(rest);
  if (sumMatch) {
    if (isInSpans(spans, afterOpen + sumMatch[0].lastIndexOf("<"))) return null;
    const sumStart = afterOpen + sumMatch[0].length;
    const sumClose = findSummaryClose(source, spans, sumStart);
    if (sumClose) {
      const close = findMatchingDetailsClose(source, spans, sumClose.end, true);
      return close ? { summary: sanitizeSummaryMarkdown(source.slice(sumStart, sumClose.start), bqPrefix), body: normalizeBodySegment(source.slice(sumClose.end, close.closeStart), linePrefix), nextCursor: close.closeEnd } : null;
    }
    if (live && !/\r?\n[ \t]*(?:>[ \t]*)?\r?\n/.test(source.slice(sumStart))) {
      return { summary: sanitizeSummaryMarkdown(source.slice(sumStart).replace(/<\/?[a-z]*$/i, ""), bqPrefix), body: "", nextCursor: source.length };
    }
    return null;
  }
  if (/^[ \t]*\r?\n/.test(rest)) {
    const bodyStart = source.indexOf("\n", afterOpen) + 1;
    const close = findMatchingDetailsClose(source, spans, bodyStart, false);
    return close ? { summary: "展开详情", body: normalizeBodySegment(source.slice(bodyStart, close.closeStart), linePrefix), nextCursor: close.closeEnd } : null;
  }
  return live && STREAMING_BARE_TAIL_RE.test(rest) ? { summary: "展开详情", body: "", nextCursor: source.length } : null;
}

function tryMatchDetailsAt(source: string, spans: ReadonlyArray<readonly [number, number]>, m: RegExpExecArray, cursor: number, live: boolean): MatchedDetailsSlice | null {
  const ctx = resolveLineContext(source, m.index, cursor);
  if (!ctx) return null;
  const payload = matchDetailsPayload(source, spans, m.index + m[0].length, ctx.linePrefix, ctx.bqPrefix, live);
  return payload ? { ...payload, replaceStart: ctx.replaceStart, linePrefix: ctx.linePrefix, blankSep: ctx.blankSep, isOpen: parseDetailsOpenAttr(m[1]) } : null;
}

function formatSentinelBlock(before: string, matched: MatchedDetailsSlice, innerBody: string, token: string, hasMoreAfter: boolean): string {
  const { blankSep, linePrefix, isOpen, summary } = matched;
  const needLeadingNl = before.length > 0 && !before.endsWith("\n");
  const lines = [
    ...(before.length > 0 ? [blankSep] : []),
    `${linePrefix}<!--${token}:open:${isOpen ? "open" : "closed"}-->`,
    blankSep,
    `${linePrefix}<!--${token}:summary-start-->`,
    blankSep,
    `${linePrefix}${summary}`,
    blankSep,
    `${linePrefix}<!--${token}:summary-end-->`,
    ...(innerBody ? [blankSep, innerBody] : []),
    blankSep,
    `${linePrefix}<!--${token}:close-->`,
    ...(hasMoreAfter ? [blankSep] : []),
  ];
  return `${before}${needLeadingNl ? "\n" : ""}${lines.join("\n")}${hasMoreAfter ? "\n" : ""}`;
}

function rewriteDetailsSegment(source: string, token: string, live: boolean): { text: string; changed: boolean } {
  if (!FAST_DETAILS_HINT_RE.test(source)) return { text: source, changed: false };
  const spans = collectProtectedSpans(source);
  let out = "";
  let cursor = 0;
  let changed = false;
  const re = new RegExp(DETAILS_TAG_RE.source, "gi");
  for (let m = re.exec(source); m !== null; m = re.exec(source)) {
    if (m.index < cursor || isInSpans(spans, m.index)) continue;
    const matched = tryMatchDetailsAt(source, spans, m, cursor, live);
    if (!matched) continue;
    changed = true;
    const before = source.slice(cursor, matched.replaceStart);
    const innerBody = matched.body ? rewriteDetailsSegment(matched.body, token, live).text : "";
    const trailingNl = /^[ \t]*\r?\n/.exec(source.slice(matched.nextCursor));
    const endCursor = matched.nextCursor + (trailingNl ? trailingNl[0].length : 0);
    out += formatSentinelBlock(before, matched, innerBody, token, endCursor < source.length);
    cursor = endCursor;
    re.lastIndex = cursor;
  }
  return changed ? { text: cursor < source.length ? out + source.slice(cursor) : out, changed: true } : { text: source, changed: false };
}

export function prepareDetailsMarkdown(source: string, live = false): { markdown: string; token: string | null } {
  if (!FAST_DETAILS_HINT_RE.test(source)) return { markdown: source, token: null };
  let token = "ocdet0";
  let idx = 0;
  while (source.includes(token)) token = `ocdet${++idx}`;
  const rewritten = rewriteDetailsSegment(source, token, live);
  return rewritten.changed ? { markdown: rewritten.text, token } : { markdown: source, token: null };
}

type MarkerKind = "open:open" | "open:closed" | "summary-start" | "summary-end" | "close";

function parseMarker(node: DetailsHastNode, prefix: string): MarkerKind | null {
  const raw = node.type === "raw" ? node.value : node.type === "element" && node.tagName === "p" && node.children?.length === 1 && node.children[0]?.type === "raw" ? node.children[0].value : null;
  const trimmed = (raw ?? "").trim();
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith("-->")) return null;
  const action = trimmed.slice(prefix.length, -3);
  return action === "open:open" || action === "open:closed" || action === "summary-start" || action === "summary-end" || action === "close" ? action : null;
}

function unwrapSummaryInlineNodes(nodes: DetailsHastNode[]): DetailsHastNode[] {
  const meaningful = nodes.filter((n) => !(n.type === "text" && !(n.value ?? "").trim()));
  if (meaningful.length === 0) return [{ type: "text", value: "展开详情" }];
  const inline: DetailsHastNode[] = [];
  meaningful.forEach((node, idx) => {
    if (idx > 0) inline.push({ type: "text", value: " " });
    if (node.type === "element" && (node.tagName === "p" || /^h[1-6]$/.test(node.tagName ?? ""))) inline.push(...(node.children ?? []));
    else inline.push(node);
  });
  return inline.length > 0 ? inline : [{ type: "text", value: "展开详情" }];
}

function findHastDetailsClose(children: DetailsHastNode[], from: number, prefix: string): number {
  let depth = 1;
  for (let j = from; j < children.length; j++) {
    const mk = parseMarker(children[j]!, prefix);
    if (mk === "open:open" || mk === "open:closed") depth += 1;
    else if (mk === "close" && --depth === 0) return j;
  }
  return -1;
}

function splitSummaryFromBody(slice: DetailsHastNode[], prefix: string) {
  let sumStart = -1;
  let depth = 0;
  for (let k = 0; k < slice.length; k++) {
    const mk = parseMarker(slice[k]!, prefix);
    if (mk === "open:open" || mk === "open:closed") depth += 1;
    else if (mk === "close") depth = Math.max(0, depth - 1);
    else if (depth === 0 && mk === "summary-start" && sumStart < 0) sumStart = k;
    else if (depth === 0 && mk === "summary-end" && sumStart >= 0) return { rawSummary: slice.slice(sumStart + 1, k), rawBody: slice.slice(k + 1) };
  }
  return { rawSummary: [] as DetailsHastNode[], rawBody: slice };
}

function buildDetailsHastNode(isOpen: boolean, summaryChildren: DetailsHastNode[], bodyChildren: DetailsHastNode[]): DetailsHastNode {
  const bodyClass = ["prose", "border-t", "border-border/70", "bg-bg/50", "px-3.5", "py-3", "text-body", "text-muted"];
  return {
    type: "element",
    tagName: "details",
    properties: { "data-oc-details": "true", ...(isOpen ? { open: true } : {}) },
    children: [
      { type: "element", tagName: "summary", properties: { "data-oc-summary": "true" }, children: summaryChildren },
      { type: "element", tagName: "div", properties: { "data-oc-details-body": "true", className: bodyClass }, children: bodyChildren },
    ],
  };
}

function transformDetailsChildren(children: DetailsHastNode[], prefix: string): DetailsHastNode[] {
  const out: DetailsHastNode[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const mk = parseMarker(child, prefix);
    if (mk === "open:open" || mk === "open:closed") {
      const closeIdx = findHastDetailsClose(children, i + 1, prefix);
      if (closeIdx > i) {
        const { rawSummary, rawBody } = splitSummaryFromBody(children.slice(i + 1, closeIdx), prefix);
        out.push(buildDetailsHastNode(mk === "open:open", unwrapSummaryInlineNodes(transformDetailsChildren(rawSummary, prefix)), transformDetailsChildren(rawBody, prefix)));
        i = closeIdx;
        continue;
      }
    }
    if (mk) continue;
    if (child.type === "element" && Array.isArray(child.children)) child.children = transformDetailsChildren(child.children, prefix);
    out.push(child);
  }
  return out;
}

export function rehypeDetails({ getToken }: { getToken: () => string | null }) {
  return (tree: DetailsHastNode) => {
    const token = getToken();
    if (token && Array.isArray(tree.children)) tree.children = transformDetailsChildren(tree.children, `<!--${token}:`);
  };
}

type DetailsDisclosureContextValue = { isOpen: boolean; toggle: () => void };
const DetailsDisclosureContext = createContext<DetailsDisclosureContextValue | null>(null);

export function MarkdownDetails({ children, className, open: defaultOpen, onToggle, ...props }: ComponentPropsWithoutRef<"details">) {
  const [isOpen, setIsOpen] = useState(() => Boolean(defaultOpen));
  const toggle = useCallback(() => setIsOpen((prev) => !prev), []);
  const ctx = useMemo(() => ({ isOpen, toggle }), [isOpen, toggle]);
  return (
    <DetailsDisclosureContext.Provider value={ctx}>
      <details
        {...props}
        open={isOpen}
        onToggle={(event) => {
          if (event.currentTarget === event.target) setIsOpen(event.currentTarget.open);
          onToggle?.(event);
        }}
        className={cn("oc-surface-card my-3 overflow-hidden rounded-xl transition-colors motion-reduce:transition-none", className)}
      >
        {children}
      </details>
    </DetailsDisclosureContext.Provider>
  );
}

function isNestedInteractiveTarget(target: EventTarget | null, currentTarget: EventTarget | null): boolean {
  const el = (target as HTMLElement | null)?.closest("a, button, input, select, textarea");
  return Boolean(el && el !== currentTarget);
}

export function MarkdownSummary({ children, className, onClick, onKeyDown, ...props }: ComponentPropsWithoutRef<"summary">) {
  const ctx = useContext(DetailsDisclosureContext);
  const isOpen = ctx?.isOpen ?? false;
  const handleClick = (event: MouseEvent<HTMLElement>) => {
    onClick?.(event);
    if (event.defaultPrevented || !ctx || isNestedInteractiveTarget(event.target, event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    ctx.toggle();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented || !ctx || (event.key !== "Enter" && event.key !== " ") || isNestedInteractiveTarget(event.target, event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    ctx.toggle();
  };
  const summaryCls = cn(
    "flex min-h-11 cursor-pointer list-none select-none items-center justify-between gap-3 px-3.5 py-2.5 sm:min-h-10 [@media(hover:none)]:min-h-11",
    "text-section font-medium text-fg transition-colors hover:bg-surface/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
    className,
  );
  const chevronCls = cn("grid size-6 shrink-0 place-items-center rounded-md transition-transform motion-reduce:transition-none", isOpen ? "rotate-90 bg-accent-soft text-accent" : "text-faint");
  return (
    <summary {...props} tabIndex={0} aria-expanded={isOpen} onClick={handleClick} onKeyDown={handleKeyDown} className={summaryCls}>
      <span className="min-w-0 flex-1 leading-snug">{children}</span>
      <span aria-hidden="true" data-oc-details-chevron="true" className={chevronCls}>
        <ChevronRight size={14} strokeWidth={1.85} />
      </span>
    </summary>
  );
}
