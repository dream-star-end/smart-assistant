import type { ReactNode } from "react";
import { cn } from "../../../lib/utils";

function classifyYamlValue(val: string): string {
  const t = val.trim();
  if (!t) return "text-fg";
  if (/^(?:true|false|null|~)$/i.test(t)) return "text-warning";
  if (/^-?\d+(?:\.\d+)*(?:[eE][+-]?\d+)?$/.test(t)) return "text-warning";
  return "text-success";
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(text);
  let key = 0;
  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={key++} className="font-semibold text-fg">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded bg-code px-1.5 py-0.5 font-mono text-caption text-fg"
        >
          {token.slice(1, -1)}
        </code>,
      );
    }
    lastIndex = match.index + token.length;
    match = tokenRe.exec(text);
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

/** 轻量安全的技能 Markdown 文档预览器（零跨模块依赖，严格保持 web-domain-manage 边界纯净）。 */
export function SkillMarkdownPreview({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fenceMatch = /^(`{3,}|~{3,})\s*(\S*)/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const curr = lines[i] ?? "";
        const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(curr.trim());
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          i += 1;
          break;
        }
        codeLines.push(curr);
        i += 1;
      }
      blocks.push(
        <pre
          key={blockKey++}
          className="overflow-x-auto rounded-xl border border-border bg-code px-4 py-3 font-mono text-meta leading-relaxed text-fg"
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // 标题
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].replace(/\s+#+$/, "");
      const headingClass =
        level === 1
          ? "text-lg font-semibold tracking-tight text-fg"
          : level === 2
            ? "text-title font-semibold tracking-tight text-fg"
            : "text-section font-semibold text-fg";
      const HeadingTag = level === 1 ? "h2" : level === 2 ? "h3" : level === 3 ? "h4" : "h5";
      blocks.push(
        <HeadingTag key={blockKey++} className={cn("pt-1", headingClass)}>
          {renderInlineMarkdown(text)}
        </HeadingTag>,
      );
      i += 1;
      continue;
    }

    // 分隔线
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push(<hr key={blockKey++} className="border-border" />);
      i += 1;
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      const ulKey = blockKey++;
      blocks.push(
        <ul key={ulKey} className="list-disc space-y-1 pl-5 text-body leading-relaxed text-fg/90">
          {items.map((item, idx) => (
            <li key={`${ulKey}-${idx}-${item.slice(0, 16)}`}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test((lines[i] ?? "").trim())) {
        items.push((lines[i] ?? "").trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      const olKey = blockKey++;
      blocks.push(
        <ol
          key={olKey}
          className="list-decimal space-y-1 pl-5 text-body leading-relaxed text-fg/90"
        >
          {items.map((item, idx) => (
            <li key={`${olKey}-${idx}-${item.slice(0, 16)}`}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = (lines[i] ?? "").trim();
      if (
        !curr ||
        /^(?:`{3,}|~{3,}|#{1,4}\s+|[-*+]\s+|\d+\.\s+|(?:[-*_]\s*){3,}$)/.test(curr)
      ) {
        break;
      }
      paraLines.push(curr);
      i += 1;
    }
    blocks.push(
      <p key={blockKey++} className="text-body leading-relaxed text-fg/90">
        {renderInlineMarkdown(paraLines.join(" "))}
      </p>,
    );
  }

  return <div className="space-y-3">{blocks}</div>;
}

export function YamlHighlightedLine({ line }: { line: string }) {
  if (/^\s*#/.test(line)) {
    return <span className="italic text-faint">{line}</span>;
  }
  const listMatch = /^(\s*)(-\s+)(.*)$/.exec(line);
  if (listMatch) {
    const [, indent, dash, rest] = listMatch;
    const nestedKv = /^([^:\n#]+?)(:)([ \t]*)(.*)$/.exec(rest);
    if (nestedKv) {
      return (
        <>
          <span>{indent}</span>
          <span className="text-accent">{dash}</span>
          <span className="text-danger">{nestedKv[1]}</span>
          <span className="text-faint">{nestedKv[2]}</span>
          <span>{nestedKv[3]}</span>
          <span className={classifyYamlValue(nestedKv[4])}>{nestedKv[4]}</span>
        </>
      );
    }
    return (
      <>
        <span>{indent}</span>
        <span className="text-accent">{dash}</span>
        <span className={classifyYamlValue(rest)}>{rest}</span>
      </>
    );
  }
  const kvMatch = /^(\s*)([^:\n#]+?)(:)([ \t]*)(.*)$/.exec(line);
  if (kvMatch) {
    const [, indent, key, colon, space, value] = kvMatch;
    return (
      <>
        <span>{indent}</span>
        <span className="text-danger">{key}</span>
        <span className="text-faint">{colon}</span>
        <span>{space}</span>
        <span className={classifyYamlValue(value)}>{value}</span>
      </>
    );
  }
  return <span className="text-success">{line}</span>;
}
