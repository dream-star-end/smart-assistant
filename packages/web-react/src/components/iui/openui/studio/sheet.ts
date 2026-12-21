import { requireSheet, sheetStyle } from "./sheetStyle";

const tags = new Set((
  "section article div header footer aside figure figcaption h1 h2 h3 h4 h5 h6 p strong b em i span small sub sup code " +
  "ol ul li dl dt dd br hr"
).split(" "));
const vector = new Set((
  "svg defs linearGradient radialGradient stop g rect path polygon polyline circle ellipse line text tspan title desc"
).split(" "));
const numeric = new Set((
  "x y x1 y1 x2 y2 width height r rx ry cx cy fx fy dx dy stroke-width stroke-opacity fill-opacity opacity offset stop-opacity"
).split(" "));
const id = /^[a-zA-Z][\w-]{0,48}$/;
const paint = /^(?:#[a-fA-F0-9]{3,8}|[A-Za-z]+|(?:rgb|hsl)a?\([\d\s,.%/]+\))$/;
const rule = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'none'; style-src 'unsafe-inline'; " +
  "img-src 'none'; font-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'";
const base = [
  ":root{color-scheme:light dark;font:15px/1.55 system-ui,sans-serif;color:CanvasText;background:Canvas}",
  "body{margin:0}*,*::before,*::after{box-sizing:border-box}h1,h2,h3,h4,h5,h6,p,figure,dl,dd{margin:0}",
  "svg{display:block}svg:not([height]){width:100%;height:auto}svg text:not([fill]){fill:currentColor}",
  "@keyframes rise{from{transform:translateY(8px);opacity:0}to{transform:translateY(0);opacity:1}}",
  "@keyframes fade{from{opacity:0}to{opacity:1}}",
].join("");
const guard = [
  "body,body *{max-width:100%!important;min-width:0!important;overflow-wrap:anywhere!important}",
  "@media(max-width:420px){body *{grid-template-columns:minmax(0,1fr)!important;flex-wrap:wrap!important}}",
  "@media(prefers-reduced-motion:reduce){*{animation:none!important}}",
].join("");

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function checkSvg(name: string, value: string) {
  if (name === "fill" || name === "stroke" || name === "stop-color") {
    requireSheet(paint.test(value) || /^url\(#[a-zA-Z][\w-]{0,48}\)$/.test(value));
    return;
  }
  if (name === "stroke-linecap") return requireSheet(/^(round|butt|square)$/.test(value));
  if (name === "stroke-linejoin") return requireSheet(/^(round|bevel|miter)$/.test(value));
  if (name === "text-anchor") return requireSheet(/^(middle|start|end)$/.test(value));
  if (name === "fill-rule") return requireSheet(/^(nonzero|evenodd)$/.test(value));
  if (name === "stroke-dasharray") {
    const steps = value.trim().split(/[,\s]+/);
    return requireSheet(steps.length <= 8 && steps.every(n => /^\d{1,4}$/.test(n) && Number(n) >= 1));
  }
  if (name === "viewBox") {
    const box = value.trim().split(/[,\s]+/).map(Number);
    requireSheet(box.length === 4 && box[2] >= 1 && box[3] >= 1);
  } else if (name === "d") {
    requireSheet(/^[MLHVCSQTAZmlhvcsqtaz\d\s,.+-]+$/.test(value) && /^[Mm]/.test(value));
  } else if (name === "points") {
    requireSheet(/^[\d\s,.+-]+$/.test(value));
  } else if (name === "transform") {
    requireSheet(/^(?:(?:translate|rotate)\([\d\s,.+-]+\)\s*){1,3}$/.test(value));
  } else if (name === "font-size") {
    requireSheet(/^\d{1,2}(?:px)?$/.test(value) && parseFloat(value) >= 10);
  } else {
    requireSheet(numeric.has(name) && /^-?(?:\d*\.)?\d+(px|%)?$/.test(value));
  }
  const numbers = value.match(/[-+]?(?:\d*\.)?\d+/g);
  requireSheet(numbers && numbers.length <= 360 && numbers.every(n => Math.abs(Number(n)) <= 4096));
}

// No DOMParser, innerHTML or active-document nodes. Serialize only accepted
// tokens, with quoted values and exact closing tags. The browser sees the
// result only in a no-privileges iframe after its deny-by-default policy.
export function prepareSheet(html: string, css: string) {
  requireSheet(typeof html === "string" && typeof css === "string" && html.trim() && html.length + css.length <= 12288);
  const repairs = new Set<string>();
  const style = sheetStyle(repairs);
  const out: string[] = [], stack: string[] = [];
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)([^<>]*)>/y;
  const attr = /\s+([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([a-zA-Z0-9_.#%-]+))/y;
  let pos = 0, count = 0;
  while (pos < html.length) {
    const begin = html.indexOf("<", pos);
    out.push(escape(html.slice(pos, begin < 0 ? undefined : begin)));
    if (begin < 0) break;
    tag.lastIndex = begin;
    const part = tag.exec(html);
    requireSheet(part);
    pos = tag.lastIndex;
    const [, close, name, rest] = part;
    if (close) {
      requireSheet(!rest.trim() && stack.pop() === name);
      out.push("</" + name + ">");
      continue;
    }
    const svg = stack.includes("svg");
    requireSheet(svg ? vector.has(name) && name !== "svg" : tags.has(name) || name === "svg");
    requireSheet(++count <= 128 && stack.length < 12);
    const raw = rest.trimEnd();
    const end = raw.endsWith("/");
    const attrs = end ? raw.slice(0, -1).trimEnd() : raw;
    const seen = new Set<string>();
    out.push("<" + name);
    for (let at = 0; at < attrs.length;) {
      attr.lastIndex = at;
      const pair = attr.exec(attrs);
      requireSheet(pair && seen.size < 22);
      at = attr.lastIndex;
      const key = pair[1];
      let value = pair[2] ?? pair[3] ?? pair[4];
      requireSheet(!seen.has(key) && value.length <= 2048);
      seen.add(key);
      if (key === "class") requireSheet(value.trim().split(/\s+/).every(word => id.test(word)));
      else if (key === "id") requireSheet(id.test(value));
      else if (key === "style") value = style.declarations(value);
      else if (key === "aria-label") requireSheet(value.length <= 180);
      else {
        requireSheet(svg || name === "svg");
        checkSvg(key, value);
      }
      out.push(" " + key + '="' + escape(value) + '"');
    }
    out.push(">");
    if (name === "br" || name === "hr") continue;
    if (end) out.push("</" + name + ">");
    else stack.push(name);
  }
  requireSheet(count && !stack.length);
  const rules = style.rules(css);
  const doc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + rule + '">' +
    '<meta name="referrer" content="no-referrer"><style>' + base + rules + guard +
    "</style><body>" + out.join("") + "</body>";
  return { doc, repairs: [...repairs], motion: style.hasMotion() };
}
