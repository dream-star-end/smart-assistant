import { stateDiff } from "../designPlan";

export const fileBudget = 16 * 1024;
const encoder = new TextEncoder();

// No automatic import from the network, persistent storage, or a guessed path.
// A pasted code fence is optional; never treat prose + a fence as executable code.
export function unpackDraft(raw: string) {
  if (raw.length > fileBudget + 32) throw new Error("实验源码不能超过 16 KB。");
  const text = raw.replace(/\r\n?/g, "\n").trim();
  const source = /^```openui[ \t]*\n([\s\S]*)\n```$/i.exec(text)?.[1].trim() ?? text;
  if (!source || source.includes("\0")) throw new Error("请提供 OpenUI 文本。");
  if (encoder.encode(source).length > fileBudget || source.split("\n").length > 80) {
    throw new Error("实验源码不能超过 16 KB 或 80 行。");
  }
  return source;
}

export function checkDraft(raw: string, validate: (source: string) => boolean) {
  const source = unpackDraft(raw);
  // External drafts are not an entry point into the signed media loader.
  if (/\bMediaCanvas\s*\(/.test(source.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) {
    throw new Error("本地草稿不能加载会话媒体。");
  }
  if (!validate(source)) throw new Error("未通过 OpenUI 检查，请检查语法、组件和变量引用。");
  return source;
}

// Only replace declared scalar initializers. Never interpolate a state value
// into an expression, an HTML attribute, or a program string.
export function snapshotDraft(source: string, values: Record<string, unknown>) {
  return source.split("\n").map((line) => {
    const match = /^\s*(\$[A-Za-z_]\w*)\s*=\s*(.+)$/.exec(line);
    if (!match || !Object.hasOwn(values, match[1])) return line;
    const [, id, initial] = match;
    let before: unknown;
    try {
      before = JSON.parse(initial);
    } catch {
      return line;
    }
    const diff = stateDiff({ [id]: before }, values);
    return Object.hasOwn(diff, id) ? id + " = " + JSON.stringify(diff[id]) : line;
  }).join("\n");
}

export function saveDraft(source: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([source], { type: "text/plain;charset=utf-8" }));
  try {
    link.href = url;
    link.download = "experiment.openui";
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    // Revoke after the browser has consumed the download request.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
