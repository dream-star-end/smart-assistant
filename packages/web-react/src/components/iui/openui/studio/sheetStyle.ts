// A small grammar, not a CSS blacklist. Emit new rules only: no escaped tokens,
// string literals, custom properties, imports, external fonts or URL-valued functions.
const properties = new Set((
  "color background background-color background-image border border-color border-radius border-width border-style " +
  "border-top border-left border-right border-bottom box-shadow font-size font-weight font-style text-align " +
  "text-decoration text-transform letter-spacing line-height display flex flex-grow flex-shrink flex-basis flex-wrap " +
  "flex-direction gap row-gap column-gap justify-content justify-items align-items align-self align-content " +
  "place-items grid-template-columns grid-template-rows grid-column grid-row width max-width height max-height " +
  "min-height margin margin-top margin-left margin-right margin-bottom padding padding-left padding-right " +
  "padding-top padding-bottom position top bottom left right inset opacity transform transform-origin " +
  "fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dashoffset animation"
).split(" "));
const funcs = new Set([
  "rgb", "rgba", "hsl", "hsla", "oklch", "linear-gradient", "radial-gradient", "conic-gradient",
  "repeat", "minmax", "min", "max", "clamp", "translate", "translateX", "translateY", "rotate", "scale",
]);
const motions = new Set(["opacity", "transform", "stroke-dashoffset"]);
const animation = /^[A-Za-z][\w-]{0,31} ([0-9]+(?:\.[0-9]+)?)(ms|s)(?: (?:ease|linear|ease-in|ease-out|ease-in-out))?(?: [1-3])?(?: alternate)?$/;
const selector = /^(?:[a-zA-Z][a-zA-Z0-9-]*|[.#][a-zA-Z][\w-]*)(?:[.#][a-zA-Z][\w-]*)?(?::hover)?$/;

export function requireSheet(value: unknown): asserts value {
  if (!value) throw new Error("Unsupported visual sheet");
}

function luminance(color: string | undefined) {
  if (color === "white") return 1;
  if (color === "black") return 0;
  if (!color || !/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color)) return;
  const hex = color.length === 4 ? color.slice(1).replace(/./g, "$&$&") : color.slice(1);
  const [r, g, b] = hex.match(/../g)!.map(pair => {
    const n = Number.parseInt(pair, 16) / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  });
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function checkValue(key: string, value: string) {
  requireSheet(properties.has(key) && value.length <= 240 && /^[a-zA-Z0-9\s%#.,()/+-]+$/.test(value));
  let depth = 0;
  for (const token of value.matchAll(/([a-zA-Z-]*)\(|\)/g)) {
    if (token[0] === ")") requireSheet(--depth >= 0);
    else requireSheet(funcs.has(token[1]) && ++depth <= 3);
  }
  const sizes = value.replace(/#[\da-fA-F]+/g, "");
  requireSheet(depth === 0 && !/\de[-+]?\d/i.test(sizes));
  for (const n of sizes.matchAll(/(\d+(?:\.\d+)?)([a-z]+|%)?/gi)) {
    const limit = /^(?:r?em|[scdl]?v[hwi]|ch|cm|mm|in|pc|pt)$/i.test(n[2]) ? 100 : 4096;
    requireSheet(Number(n[1]) <= limit);
  }
  if (value.includes("repeat(")) {
    requireSheet(/^grid-template-(rows|columns)$/.test(key) && /^repeat\(\s*[1-6]\s*,/.test(value));
    requireSheet(value.indexOf("repeat(", 1) < 0);
  }
  if (key === "box-shadow") requireSheet(/^[\d.\s-]+px(?: +[\d.-]+px){1,3} +[#\w-]+$/.test(value) &&
    value.split(" ").slice(0, -1).every(part => Math.abs(parseFloat(part)) <= 32));
  if (key === "transform") {
    requireSheet(value.split("scale(").length <= 2);
    for (const m of value.matchAll(/scale\(([^)]*)\)/g)) requireSheet(Math.abs(Number(m[1])) <= 3);
  }
  if (key === "grid-row" || key === "grid-column") {
    requireSheet(/^(?:span )?-?[1-9](?: ?\/ ?(?:span )?-?[1-9])?$/.test(value));
  }
  if (key === "position") requireSheet(/^(static|relative|absolute)$/.test(value));
  if (key === "display") requireSheet(/^(block|inline|inline-block|flex|inline-flex|grid|inline-grid)$/.test(value));
  if (key === "animation") {
    const m = animation.exec(value);
    requireSheet(m);
    const seconds = Number(m[1]) / (m[2] === "ms" ? 1000 : 1);
    requireSheet(seconds >= 0.5 && seconds <= 5);
  }
}

export function sheetStyle(repairs: Set<string>) {
  let count = 0;
  let motion = false;
  function declarations(input: string, frame = false) {
    const pairs = new Map<string, string>();
    for (const decl of input.split(";")) {
      if (!decl.trim()) continue;
      const [raw, val] = decl.split(":");
      requireSheet(val && decl.indexOf(":") === decl.lastIndexOf(":") && ++count <= 220);
      const key = raw.trim();
      let value = val.trim().replace(/\s+/g, " ");
      checkValue(key, value);
      if (frame) requireSheet(motions.has(key));
      if (key === "animation") motion = true;
      if (key === "font-size") {
        requireSheet(/^(?:\d*\.)?\d+(px|rem)$/.test(value));
        const px = Number.parseFloat(value) * (value.endsWith("rem") ? 16 : 1);
        if (px < 12 || px > 80) {
          repairs.add("调整过小或过大的字号");
          value = Math.min(80, Math.max(12, px)) + "px";
        }
      }
      if (key === "width" && value.endsWith("px") && parseFloat(value) > 280) {
        repairs.add("固定宽度已适配窄屏");
        value = "min(100%, " + value + ")";
      }
      pairs.set(key, value);
    }
    const bg = luminance(pairs.get("background-color") ?? pairs.get("background"));
    const fg = luminance(pairs.get("color"));
    if (bg !== undefined && fg !== undefined && (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) < 4.5) {
      pairs.set("color", bg >= 0.18 ? "black" : "white");
      repairs.add("提升文字对比度");
    }
    return [...pairs].map(([k, v]) => k + ":" + v).join(";");
  }
  function rules(input: string) {
    const out: string[] = [];
    let rest = input.trim();
    while (rest) {
      const match = /^@keyframes\s+([A-Za-z][\w-]{0,31})\s*\{/.exec(rest);
      if (match) {
        rest = rest.slice(match[0].length).trim();
        out.push("@keyframes " + match[1] + "{");
        let frames = 0;
        while (!rest.startsWith("}")) {
          const step = /^(from|to|100%|\d{1,2}%)\s*\{([^{}]*)\}/.exec(rest);
          requireSheet(step && ++frames <= 8);
          out.push(step[1] + "{" + declarations(step[2], true) + "}");
          rest = rest.slice(step[0].length).trim();
        }
        out.push("}");
        rest = rest.slice(1).trim();
        continue;
      }
      const rule = /^([^{}]+)\{([^{}]*)\}/.exec(rest);
      requireSheet(rule && rule[1].length <= 128 && out.length <= 80);
      for (const group of rule[1].split(",")) {
        const parts = group.trim().split(/\s+/);
        requireSheet(parts.length <= 3 && parts.every(p => selector.test(p)));
      }
      out.push(rule[1] + "{" + declarations(rule[2]) + "}");
      rest = rest.slice(rule[0].length).trim();
    }
    return out.join("");
  }
  return { rules, declarations, hasMotion: () => motion };
}
