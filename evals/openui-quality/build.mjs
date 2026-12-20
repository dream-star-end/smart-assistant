// A development artifact only. Build two checked out web components in
// one React tree. No external content, model, API access or user transcripts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, "../../packages/web-react");
if (!process.argv[2] || !process.argv[3]) throw Error("Expected output directory and phase 5 source tree");
const out = resolve(process.argv[2]);
const before = resolve(process.argv[3], "packages/web-react/src/components/iui/openui");
if (readFileSync(join(before, "Diagram.tsx"), "utf8").includes("throughPoint")) throw Error("Expected the previous renderer");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "build-"));
await buildHarnessPage({
  harness: relative(join(web, "browser-tests"), join(here, "lab.tsx")), assetDir: dir,
  plugins: [{ name: "quality-lab", setup(api) {
    const opts = api.initialOptions;
    opts.minify = true;
    opts.loader[".openui"] = "text";
    opts.alias["quality-baseline"] = join(before, "OpenUiBlock.tsx");
    for (const name of ["react", "react-dom", "zod", "@openuidev/lang-core", "@openuidev/react-lang"]) {
      opts.alias[name] = dirname(findPackage(name));
    }
    api.onLoad({ filter: /[\\/](?:styles[\\/]prose|components[\\/]iui[\\/].+)\.css$/ }, ({ path }) =>
      ({ contents: readFileSync(path, "utf8"), loader: "css" }));
  } }],
});
function findPackage(name) {
  for (const base of [web, resolve(here, "../..")]) {
    const file = join(base, "node_modules", name, "package.json");
    if (existsSync(file)) return file;
  }
  throw Error("Missing workspace dependency: " + name);
}
const css = ["styles.css", "app.css"].map(f => readFileSync(join(dir, f), "utf8")).join("\n")
  .replace(/@font-face\s*\{[^}]*\}/g, "").replace(/url\((?!data:)[^)]*\)/g, "none");
const js = readFileSync(join(dir, "app.js"), "utf8").replace(/<\/script/gi, "<\\/script");
writeFileSync(join(out, "lab.html"), `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:">
<title>从简 · 交互设计实验室</title><style>${css}\n${readFileSync(join(here, "lab.css"), "utf8")}</style>
<div id="root"></div><script>${js}</script></html>`);
