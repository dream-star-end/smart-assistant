import { strToU8, zipSync } from "fflate";
import type { Mark } from "../types";
import { mm, type Layout } from "./contract";
import { vectorPdf } from "./pdf";
import { tiff } from "./tiff";

// Do not interpolate a file name, path, command, option, comment, label or URL.
// The only user-controlled text in TeX is the escaped, single-line caption.
const escapes: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "#": "\\#", "%": "\\%", "$": "\\$",
  "&": "\\&", "_": "\\_", "^": "\\textasciicircum{}", "~": "\\textasciitilde{}",
};
function caption(raw: string) {
  return Array.from(raw.normalize("NFC"), c => escapes[c] ??
    (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/u.test(c) ? " " : c)).join("");
}

function bundle(pdf: string, title: string, layout: Layout) {
  const width = mm(layout);
  const figure = [
    "\\begin{figure" + (layout === "double" ? "*" : "") + "}[tbp]",
    "  \\centering",
    "  \\includegraphics[width=" + width + "mm]{figure.pdf}",
    "  \\caption{" + caption(title) + "}",
    "\\end{figure" + (layout === "double" ? "*" : "") + "}", "",
  ].join("\n");
  const standalone = [
    "% XeLaTeX, UTF-8. No shell escape required.",
    "\\documentclass[UTF8]{ctexart}",
    "\\usepackage{graphicx}",
    "\\usepackage[a4paper,textwidth=" + width + "mm]{geometry}",
    "\\begin{document}",
    "\\input{figure.tex}",
    "\\end{document}", "",
  ].join("\n");
  const archive = zipSync({
    "figure.pdf": strToU8(pdf),
    "figure.tex": strToU8(figure),
    "standalone.tex": strToU8(standalone),
    "README.txt": strToU8("XeLaTeX (ctexart + graphicx + geometry): xelatex -no-shell-escape standalone.tex\n" +
      "For your manuscript, copy figure.pdf and figure.tex, load graphicx, and use \\input{figure.tex}.\n" +
      "Width: " + width + " mm. The PDF uses viewer-provided Latin and Chinese fonts; it is not PDF/A.\n"),
  }, { level: 4, mtime: new Date(2000, 0, 1) });
  return new Blob([Uint8Array.from(archive)], { type: "application/zip" });
}

export async function publication(format: "vector" | "tiff" | "tex", marks: Mark[], title: string,
  layout: Layout): Promise<Blob> {
  if (format === "tiff") return tiff(marks, title, layout);
  const pdf = vectorPdf(marks, title, layout);
  return format === "tex" ? bundle(pdf, title, layout) : new Blob([pdf], { type: "application/pdf" });
}
