---
name: document-writing
description: Generate polished Word/DOCX documents through Pandoc/Quarto or structured YAML/JSON, then render and inspect every page and scrub private metadata before delivery. Use for reports, papers, proposals, Word files, DOCX export, or formula-heavy documents.
---

# High-quality Word/DOCX authoring and tiered QA

A created `.docx` is an intermediate artifact, but QA depth scales with document complexity and length rather than forcing full-page screenshot loops on simple memos or minor edits. Never rename HTML/plain text to `.docx`, and never rasterize equations unless the user explicitly requests images.

## 0. Tiered QA routing (L1 fast lane vs L2 visual QA)

- **L1 Fast Lane** (plain-text minutes, simple memos, `<= 3` pages with no equations and no complex tables):
  `oc-docx build/convert` → `oc-docx check` / `oc-docx inspect` (structure, non-empty, and page count check) → `oc-docx scrub` → `oc-artifact-qa deliver`. **Skip** LibreOffice page rendering (`oc-docx render`) and multimodal visual `Read`.
- **L2 Tiered Sampling QA** (formal reports, papers, contracts, docs with equations/charts/cover/TOC/complex tables, or user-supplied `reference.docx`):
  - **`<= 10` pages (polished layout)**: retain full page-by-page `vision-page-*.jpg` visual `Read`.
  - **`> 10` pages (long documents)**: run full-document static layout scan via `oc-docx check` + `oc-docx inspect --json`, and perform multimodal visual `Read` **only on cover / TOC / first & last pages + edited pages ±1 page** (inspect additional pages only if the static scan flags an anomaly).

## Choose the authoring path

Use `convert` for editable Word equations, citations/cross-references, image-heavy documents, or a user-supplied Word template:

```bash
oc-docx convert report.qmd -o /home/agent/.openclaude/generated/report-draft.docx
oc-docx convert report.md --reference-doc /path/to/reference.docx \
  -o /home/agent/.openclaude/generated/report-draft.docx
# Legacy `oc-docx report.md -o ...` remains supported.
```

Keep equations as LaTeX `$...$` / `$$...$$`; Pandoc/Quarto converts them to native editable OMML.

### Single-source metrics binding (prevent A-vs-B drift)

Never hand-transcribe simulation or experiment numbers into prose. Export metrics to `metrics.json` from scripts, reference them in `.md/.qmd` via `{{metric:key.path|.2f}}` (also supports `|fmt:.2%`, `|scale:100|.1f`, or frontmatter `metrics: metrics.json`), and expand deterministically during conversion:

```bash
oc-docx convert report.md --metrics metrics.json \
  -o /home/agent/.openclaude/generated/report-draft.docx
```

Missing keys, `null`/`NaN`/`Inf`, or invalid paths fail closed so figures, tables, and prose stay strictly synchronized.

Use `build` when the document has no equations/cross-references but needs a polished cover, header/footer, theme, callouts, code blocks, quotes, or styled tables:

```yaml
document:
  title: Document title
  author: Only set when explicitly requested by the user
  cover: true
  table_of_contents: true
  table_of_contents_mode: static  # static / field / both
sections:
  - heading: First section
    level: 1
    blocks:
      - type: paragraph
        text: Body text
      - type: callout
        kind: warning  # info / warning / success / danger
        title: Note
        text: Important information
      - type: table
        headers: [Column A, Column B]
        rows: [[A, B]]
```

Supported blocks: `paragraph`, `bullets`, `numbered`, `code`, `table`, `quote`, `callout`, `link`, `page_break`.

```bash
oc-docx build content.yaml -o /home/agent/.openclaude/generated/report-draft.docx
```

## Scientific static pre-check gate (`oc-docx check`)

Before review or delivery, always run `oc-docx check` (add `--expect-formulas` whenever the source contains equations):

```bash
oc-docx check /home/agent/.openclaude/generated/report-draft.docx --expect-formulas
```

This deterministically blocks residual placeholders (`[需核查]`, `TODO`, `{{...}}`, `[[claim:...]]`), broken figure/table/equation/reference cross-references, corrupted OMML equations, and LibreOffice trailing Chinese punctuation loss, and prints `symbol_table` for symbol consistency review.

## Lossless reading of existing DOCX (`oc-docx extract --latex`)

When reading or reviewing an existing `.docx`, **never** dump plain text that strips equations. Always extract with OMML-to-LaTeX fidelity and table structure preserved; for large documents, inspect `--toc` first and read per `--section` to avoid 20MB context overflow:

```bash
oc-docx extract paper.docx --latex
oc-docx extract paper.docx --toc
oc-docx extract paper.docx --section "3" --latex
```

## On-demand highlighted revision dual-delivery, structure conservation, and anti-AI style check

**Only when the user explicitly requests tracked-change comparison or formal contract review**, produce both clean and yellow-highlighted revision copies. For routine revisions or minor edits, regenerate a single clean `.docx` and run the matching L1/L2 QA tier—never force a 2x dual-document visual QA loop on routine tweaks. When producing a diff or major revision, verify `structure_conservation` (to prevent accidentally dropping headings, table columns, or equations; pass `--strict-structure` for hard gating), and run `oc-stylecheck`:

```bash
oc-docx diff --base old.docx --revised new.docx \
  --out-clean /home/agent/.openclaude/generated/clean.docx \
  --out-highlighted /home/agent/.openclaude/generated/marked.docx

oc-stylecheck /home/agent/.openclaude/generated/clean.docx
# Optionally enforce user style prohibitions:
oc-stylecheck /home/agent/.openclaude/generated/clean.docx \
  --style-file /home/agent/.openclaude/research/style/profile.md
```

## L2 render and tiered visual inspection

For L2 documents, the QA directory must be inside the vision-safe generated root:

```bash
QA=/home/agent/.openclaude/generated/report-qa
oc-docx render /home/agent/.openclaude/generated/report-draft.docx -o "$QA" --emit-pdf
oc-docx inspect /home/agent/.openclaude/generated/report-draft.docx \
  --render-dir "$QA" --json "$QA/report.json"
```

For each page, `render` keeps the 160-DPI `page-N.png` and creates a matching, sub-4.5MB `vision-page-N.jpg`. Inspect vision copies by page-count tier (do not call the retired `oc-vision` command):

- **`<= 10` pages**: enumerate all `vision-page-*.jpg` in natural order and `Read` each page:
  ```bash
  find "$QA" -maxdepth 1 -type f -name 'vision-page-*.jpg' -print | sort -V
  ```
- **`> 10` pages**: rely on `oc-docx inspect --json` for full-page static layout checks (widows/orphans, overflow, blank pages, missing glyphs) and `Read` **cover, TOC, first/last pages, and edited pages ±1 page** (plus any page flagged by `inspect`).

Check for clipping, broken tables, odd page breaks, missing glyphs, header/footer errors, blank pages, or overcrowding. If any inspected page fails, edit the source, regenerate, re-render, re-run inspect, and re-check the affected pages (`<= 10` pages may re-check all). Automated warnings do not replace visual review of the sampled pages, and dual-delivery runs visual QA once on the final deliverable rather than duplicating a 2x loop.

## Privacy cleanup and final validation

Do not use `author: OpenClaude` / `author: 从简`. Preserve title and preserve author only when explicitly requested:

```bash
oc-docx scrub /home/agent/.openclaude/generated/report-draft.docx \
  -o /home/agent/.openclaude/generated/report.docx --keep-title
# Add --keep-author only for an explicitly requested author.
oc-docx inspect /home/agent/.openclaude/generated/report.docx
unzip -tq /home/agent/.openclaude/generated/report.docx
```

For formula documents, verify scrub preserved editable equations:

```bash
unzip -p /home/agent/.openclaude/generated/report.docx word/document.xml | grep -q 'm:oMath'
```

Scrub changes metadata/`rsid`, not visible layout, so it does not require another render after a passed visual review.

## Delivery

```bash
oc-docx convert ... [--metrics metrics.json] -o "$OUT.docx"
oc-docx check "$OUT.docx" --expect-formulas   # when the source contains $...$
# VERDICT!=PASS → edit source and convert again, at most 2 rounds, then fail explicitly
oc-stylecheck "$OUT.docx"                     # optional --style-file for user prohibitions
oc-docx scrub ...
oc-artifact-qa deliver --input "$FINAL.docx"
# If L0 FAIL: retry generation once with a new filename; second FAIL → tell the user the failures[].message. Never print that path.
```

Print **only** the FINAL absolute path, on its own line. Do not wrap it in a fenced code block. Never invent URLs, ports, tokens, or curl fallbacks. Do not print `.deliver.json` sidecars. Two or more deliverables → `oc-artifact-qa pack --out /home/agent/.openclaude/generated/<stem>.zip -- file1 file2` and print the zip path only.

Return the absolute path of the cleaned final DOCX and any requested source or highlighted revision file. Do not deliver internal QA images unless requested. Use only the documented `oc-docx`/`oc-docxcheck`/`oc-stylecheck`/`oc-artifact-qa` commands.
